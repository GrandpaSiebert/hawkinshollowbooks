const { renderThemeLibrary } = require('./theme-song-library');
const { reconcileCatalog } = require('./public-book-catalog');
const { renderAvailability, renderFilters, verifiedLink } = require('./book-availability');
const { renderThemeSection, validateDestinations } = require('./page-themes');
const { renderCommunityContent, renderCommunityTheme } = require('./community-page');
const { renderDiscoveryHub, renderCompleteBookshelf, renderKeepExploring } = require('./visitor-discovery');
const { getImageAlt, imageAlt } = require('./image-alt-text');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const sharp = require('sharp');
const { writeLibraryArtifacts } = require('./library-scanner');
const { writeAmazonKdpArtifact } = require('./amazon-kdp-import');
const { writeCharacterCanonArtifact } = require('./character-canon-import');
const { writeWorldCanonArtifacts } = require('./world-canon-import');
const { readFreebieYoutubeRouting } = require('./freebie-routing-import');
const { writeFreebieManuscriptArtifact } = require('./freebie-manuscript-import');
const { attachPublishedTitleArt } = require('./freebie-title-art-media');
const {
  createFreebieDiscoveryRecords,
  createFreebieDiscoveryVocabulary,
  createFreebieSearchIndexRecord
} = require('./freebie-discovery');
const {
  createFreebiePageAssociationIndex,
  renderFreebieAssociationSections
} = require('./freebie-page-associations');
const { project: projectStoryMasters } = require('./project-story-masters');
const {
  APPROVED_COMPATIBILITY_REDIRECTS,
  createCanonicalBookRouteRegistry,
  createKdpLiveBookIdSet,
  getBookCharactersRoute,
  getCanonicalBookId,
  getCanonicalBookRoute,
  getPublishedRoutableBooks,
  isKdpLiveBook
} = require('./canonical-book-routes');
const {
  getEntityMetaDescription,
  getFreebieMetaDescription,
  getVerifiedSocialImageUrl,
  normalizeMetadataTitle,
  normalizeMetaDescription
} = require('./search-presentation-metadata');
const {
  createPublicDiscoveryIndex,
  createPublicEntityGraph,
  createPublicEntityIndex
} = require('./public-discovery-index');
const {
  CONTINUATION_COLLECTIONS,
  getPublicSurfaceEligibility,
  isPublicEntityEligible
} = require('./public-surface-eligibility');
const { finalizeSearchTitles } = require('./search-titles');
const { writeSitemapLastmod } = require('./sitemap-lastmod');
const { loadBookDiscoveryAnnotations } = require('./discovery-book-annotations');

const root = path.join(__dirname, '..');
const buildDir = path.join(root, 'build-recovery');
const outputDirs = [buildDir];
const PUBLIC_GENERATED_ARTIFACTS = Object.freeze([
  'entity-graph.json',
  'entity-index.json',
  'public-discovery-index.json',
  'search-index.json'
]);
const authorityRegistryPath = path.join(root, 'data', 'canonical-authority-registry.json');
let libraryIndexBookLookupCache = null;
const storyMasterCharacterNameCache = new Map();

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function resetDir(dir) {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 200
    });
  } catch (error) {
    const code = error && error.code ? String(error.code) : '';
    if (code !== 'EPERM' && code !== 'ENOTEMPTY' && code !== 'EBUSY') {
      throw error;
    }

    // On Windows, transient file locks can block whole-directory removal.
    // Fall back to best-effort cleanup so generation can continue.
    ensureDir(dir);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      try {
        fs.rmSync(entryPath, {
          recursive: true,
          force: true,
          maxRetries: 8,
          retryDelay: 200
        });
      } catch (entryError) {
        const entryCode = entryError && entryError.code ? String(entryError.code) : 'UNKNOWN';
        console.warn(`[recovery warning] cleanup lock persisted for ${entryPath} (${entryCode}); continuing.`);
      }
    }
  }
  ensureDir(dir);
}

function copyDir(srcDir, destDir) {
  ensureDir(destDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

function readJsonIfExists(relativePath) {
  const filePath = path.join(root, relativePath);
  if (!fs.existsSync(filePath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadCanonicalAuthorityRegistry() {
  if (!fs.existsSync(authorityRegistryPath)) {
    throw new Error('Missing canonical authority registry: data/canonical-authority-registry.json');
  }
  const parsed = JSON.parse(fs.readFileSync(authorityRegistryPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.entities || typeof parsed.entities !== 'object') {
    throw new Error('Invalid canonical authority registry: expected an entities object.');
  }
  return parsed;
}

function getRegistryEntityConfig(authorityRegistry, entityKey) {
  const configured = authorityRegistry && authorityRegistry.entities && authorityRegistry.entities[entityKey]
    ? authorityRegistry.entities[entityKey]
    : {};
  if (!configured.canonicalAuthority || !configured.canonicalSource || !configured.canonicalPath) {
    throw new Error(`Canonical authority registry is missing the ${entityKey} source contract.`);
  }
  return configured;
}

function resolvePathValue(sourceObject, sourcePath) {
  if (!sourcePath) {
    return sourceObject;
  }

  return String(sourcePath)
    .split('.')
    .filter((token) => token.length > 0)
    .reduce((current, token) => {
      if (!current || typeof current !== 'object') {
        return null;
      }
      return current[token];
    }, sourceObject);
}

function selectEntitySourceRecords(entityKey, authorityRegistry, sourceObjectsByFile) {
  const config = getRegistryEntityConfig(authorityRegistry, entityKey);

  const canonicalObject = sourceObjectsByFile[config.canonicalSource] || null;
  const canonicalRecords = resolvePathValue(canonicalObject, config.canonicalPath);
  if (!Array.isArray(canonicalRecords) || canonicalRecords.length === 0) {
    throw new Error(`Current Library-derived ${entityKey} records are missing from ${config.canonicalSource}.`);
  }
  return {
    records: canonicalRecords,
    authority: config.canonicalAuthority,
    activeSource: `${config.canonicalSource} (${config.canonicalPath})`
  };
}

function toOutputAssetPath(assetPath, pathPrefix = '') {
  return `${pathPrefix}${assetPath.replace(/^\//, '')}`;
}

function getBannerForPage(page, banners) {
  if (!page || !banners) {
    return null;
  }

  const candidates = [page.bannerSlug, page.slug === 'index' ? 'home' : null, page.slug];
  for (const key of candidates) {
    if (key && banners[key]) {
      return banners[key];
    }
  }

  return null;
}

function toSlug(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizePlaceNameForArtwork(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^\s*\d+[.)\-\s]*/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

let placeArtworkLookupCache = null;

function getPlaceArtworkLookup() {
  if (placeArtworkLookupCache) {
    return placeArtworkLookupCache;
  }

  const fromDirectory = (folderName, suffixPattern) => {
    const dirPath = path.join(root, 'assets', folderName);
    const entries = fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : [];
    const map = new Map();
    for (const fileName of entries) {
      const ext = path.extname(fileName).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        continue;
      }
      const withoutExt = path.basename(fileName, ext);
      const baseName = withoutExt
        .replace(suffixPattern, '')
        .replace(/\s+for$/i, '')
        .trim();
      const key = normalizePlaceNameForArtwork(baseName);
      if (!key || map.has(key)) {
        continue;
      }
      map.set(key, `/assets/${folderName}/${fileName}`);
    }
    return map;
  };

  placeArtworkLookupCache = {
    environments: fromDirectory('environments', /-hep-v\d+.*$/i),
    landmarks: fromDirectory('landmarks', /-hlp-v\d+.*$/i)
  };

  return placeArtworkLookupCache;
}

function getPlaceArtworkPathByName(placeName, placeKind = '') {
  const artworkAliases = {
    'reading nook': 'reading knook',
    'council circle hollow gathering': 'council circle'
  };
  const normalizedName = normalizePlaceNameForArtwork(placeName);
  const key = artworkAliases[normalizedName] || normalizedName;
  if (!key) {
    return '';
  }

  const lookup = getPlaceArtworkLookup();
  const kind = String(placeKind || '').toLowerCase();

  if (kind === 'landmark') {
    return lookup.landmarks.get(key) || lookup.environments.get(key) || '';
  }

  const direct = lookup.environments.get(key) || lookup.landmarks.get(key) || '';
  return direct;
}

function getPlaceThumbnailPath(place) {
  const kind = place.type === 'landmark' ? 'Landmark' : 'Place';
  return getPlaceArtworkPathByName(place.name, kind)
    ? `assets/place-thumbnails/${toSlug(`${place.type}-${place.id}`)}.webp`
    : '';
}

async function writePlaceThumbnails(entityIndex) {
  const places = [...(entityIndex.byType.environments || []), ...(entityIndex.byType.landmarks || [])];
  for (const place of places) {
    const thumbnailPath = getPlaceThumbnailPath(place);
    if (!thumbnailPath) continue;
    const source = getPlaceArtworkPathByName(place.name, place.type === 'landmark' ? 'Landmark' : 'Place');
    const bytes = await sharp(path.join(root, source.replace(/^\//, '')))
      .rotate()
      .resize({ width: 480, height: 320, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    for (const outputDir of outputDirs) {
      const destination = path.join(outputDir, thumbnailPath);
      ensureDir(path.dirname(destination));
      fs.writeFileSync(destination, bytes);
    }
  }
}

function getRelationshipArtworkPath(relationship) {
  const sourceCode = path.basename(String(relationship.sourceDocument || '').replace(/\\/g, '/')).replace(/ Visual Canon\.docx$/i, '');
  const code = ({'Emm-Har-Spe':'Har-Emm-Spe','G[a-Ali':'Gpa-Ali','Trinity-Mimi':'Tri-Mim'})[sourceCode] || sourceCode;
  if (!/^[A-Za-z]+(?:-[A-Za-z]+)+$/.test(code)) return '';
  const source = 'assets/characters/relationships/' + code + '-RELHP-V001.png';
  return fs.existsSync(path.join(root, source)) ? source : '';
}
function getRelationshipPortraitPath(relationship) {
  return getRelationshipArtworkPath(relationship) ? 'assets/relationship-portraits/' + toSlug(relationship.id) + '.webp' : '';
}
function getCharacterThumbnailPath(character) {
  return character.heroImage && fs.existsSync(path.join(root,character.heroImage.replace(/^\//,'')))
    ? 'assets/character-thumbnails/' + toSlug(character.id) + '.webp' : '';
}
async function writeRelationshipPortraits(entityIndex) {
  for (const character of entityIndex.byType.characters || []) {
    const thumbnail = getCharacterThumbnailPath(character); if (!thumbnail) continue;
    const bytes = await sharp(path.join(root,character.heroImage.replace(/^\//,''))).rotate().resize({width:192,height:192,fit:'inside',withoutEnlargement:true}).webp({quality:80}).toBuffer();
    for (const outputDir of outputDirs) { const destination = path.join(outputDir,thumbnail); ensureDir(path.dirname(destination)); fs.writeFileSync(destination,bytes); }
  }
  for (const relationship of entityIndex.byType.relationships || []) {
    const source = getRelationshipArtworkPath(relationship);
    if (!source) continue;
    const bytes = await sharp(path.join(root, source)).rotate().resize({width:960,height:720,fit:'inside',withoutEnlargement:true}).webp({quality:82}).toBuffer();
    for (const outputDir of outputDirs) {
      const destination = path.join(outputDir, getRelationshipPortraitPath(relationship));
      ensureDir(path.dirname(destination)); fs.writeFileSync(destination,bytes);
    }
  }
}

async function writeHomepagePreviews() {
  for (const artwork of readJson('data/homepage-illustrations.json').illustrations) {
    if (!artwork.image.startsWith('assets/homepage-previews/')) continue;
    const bytes = await sharp(path.join(root, artwork.source)).rotate()
      .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer();
    for (const outputDir of outputDirs) {
      const destination = path.join(outputDir, artwork.image);
      ensureDir(path.dirname(destination));
      fs.writeFileSync(destination, bytes);
    }
  }
}

function toBookPageSlug(book) {
  const safeId = getCanonicalBookId(book) || 'unknown'
    .replace(/[^A-Za-z0-9+-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const safeTitle = (book.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  return safeTitle ? `${safeId}-${safeTitle}` : safeId;
}

function getBookPageHref(book) {
  if (book.publicPagePath) return book.publicPagePath;
  return `books/${toBookPageSlug(book)}.html`;
}

function renderCompatibilityRedirect(site, redirect) {
  const targetHref = path.relative(path.dirname(redirect.route), redirect.targetRoute).replace(/\\/g, '/');
  const targetUrl = `${String(site.domain || '').replace(/\/$/, '')}/${redirect.targetRoute}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="0; url=${targetHref}" />
  <meta name="robots" content="noindex, follow" />
  <link rel="canonical" href="${targetUrl}" />
  <title>Page moved | Hawkins Hollow</title>
</head>
<body>
  <p>This page has moved. <a href="${targetHref}">Continue to the current page</a>.</p>
</body>
</html>`;
}

function getBookCoverBanner(book) {
  if (!book || !book.coverImage) {
    return null;
  }

  const title = getBookPublicTitle(book) || getCanonicalBookId(book);
  return {
    image: toOutputAssetPath(book.coverImage),
    alt: `Cover image for ${title}`,
    bannerId: 'book-cover'
  };
}

function getBookCompanionResourcesHref(book, hasResources = true) {
  return hasResources
    ? `../resources.html?story=${encodeURIComponent(String(getCanonicalBookId(book) || '').trim())}`
    : '../resources.html';
}

function getBookLegacyAliases(book) {
  const aliases = book && book.identity && Array.isArray(book.identity.legacyAliases)
    ? book.identity.legacyAliases
    : [];
  return aliases
    .map((value) => String(value || '').trim())
    .filter((value) => value.length > 0);
}

function getBookPublicTitle(book) {
  return String((book && (book.title || book.name)) || '').trim();
}

function createBookPagePresentationModel(book, bookModel, storyMasterRecord, characterByCanonicalId, companionResourceRegistry) {
  const canonicalId = getCanonicalBookId(book);
  // A legacy master for the same ID must not override a verified edition.
  const editionMaster = bookModel?.sourceMetadata?.storyMaster;
  if (editionMaster && storyMasterRecord && storyMasterRecord.sourceDocument !== editionMaster) storyMasterRecord = null;
  const curatedDescription = String(bookModel && bookModel.description || '').trim();
  const websiteDescription = storyMasterRecord && storyMasterRecord.fields && storyMasterRecord.fields.websiteDescription;
  const readingAge = storyMasterRecord && storyMasterRecord.fields && (storyMasterRecord.fields.readingAge || storyMasterRecord.fields.ageRange);
  const storyMasterThemes = storyMasterRecord && storyMasterRecord.fields && storyMasterRecord.fields.themes;
  const curatedThemes = Array.isArray(bookModel && bookModel.themes) ? bookModel.themes.filter(Boolean) : [];
  const canUseStoryMasterWebsiteDescription = websiteDescription
    && String(websiteDescription.value || '').trim();
  const canUseStoryMasterThemes = !bookModel?.sourceMetadata && storyMasterThemes && Array.isArray(storyMasterThemes.value) && storyMasterThemes.value.length > 0;
  const resolvedParticipants = [];
  const unresolvedParticipants = [];
  const seenCharacterIds = new Set();
  for (const fieldName of bookModel?.sourceMetadata ? [] : ['mainCharacters', 'featuredCharacters', 'characterDependencies']) {
    const field = storyMasterRecord && storyMasterRecord.fields && storyMasterRecord.fields[fieldName];
    for (const resolution of (field && field.resolutions) || []) {
      const provenance = { sourceDocument: field.sourceDocument, sourceSection: field.sourceSection, sourceLabel: field.sourceLabel, extractionMethod: field.extractionMethod, sourceField: fieldName };
      const character = (resolution.resolutionStatus === 'exact' || resolution.resolutionStatus === 'resolved-alias') ? characterByCanonicalId.get(String(resolution.canonicalId || '').toUpperCase()) : null;
      if (character && !seenCharacterIds.has(resolution.canonicalId)) {
        seenCharacterIds.add(resolution.canonicalId);
        resolvedParticipants.push({ canonicalId: resolution.canonicalId, character, provenance });
      } else if (!character) {
        unresolvedParticipants.push({ rawValue: resolution.rawValue, resolutionStatus: resolution.resolutionStatus, provenance });
      }
    }
  }
  // Completed release imports retain their explicitly resolved cast in the
  // canonical catalog; a clean runner need not hold the production Word file.
  if (bookModel?.sourceMetadata && (bookModel.publicAvailability?.print || bookModel.publicAvailability?.subscription)) {
    for (const id of bookModel.characters || []) {
      const canonicalId = String(id).toUpperCase(), character = characterByCanonicalId.get(canonicalId);
      const provenance = {sourceDocument:bookModel.sourceMetadata.storyMaster,sourceSection:'Verified release catalog',sourceLabel:'Imported canonical cast',extractionMethod:'verified-release-import',sourceField:'catalog.characters'};
      if (character && !seenCharacterIds.has(canonicalId)) {seenCharacterIds.add(canonicalId);resolvedParticipants.push({canonicalId,character,provenance});}
      else if (!character) unresolvedParticipants.push({rawValue:id,resolutionStatus:'unknown-canonical-character',provenance});
    }
  }
  const resources = getCompanionResourcesForBook(book, companionResourceRegistry);

  const storyFieldValue = (fieldName) => {
    const field = storyMasterRecord && storyMasterRecord.fields && storyMasterRecord.fields[fieldName];
    return field && String(field.value || '').trim() ? String(field.value).trim() : '';
  };
  const bookModelSummary = String(bookModel && bookModel.summary || '').trim();

  return {
    storyMasterWebsiteDescription: canUseStoryMasterWebsiteDescription
      ? {
          value: String(websiteDescription.value).trim(),
          provenance: {
            sourceDocument: websiteDescription.sourceDocument,
            sourceSection: websiteDescription.sourceSection,
            sourceLabel: websiteDescription.sourceLabel,
            extractionMethod: websiteDescription.extractionMethod,
            selectionReason: 'Story Master Website Description is the authoritative lead for this book page.'
          }
        }
      : null
    ,
    storyMasterLongDescription: storyFieldValue('longDescription') || null,
    storyMasterShortDescription: storyFieldValue('shortDescription') || null,
    bookModelSummary: bookModelSummary || null,
    readingAge: readingAge && String(readingAge.value || '').trim() ? { value: String(readingAge.value).trim(), provenance: readingAge } : null,
    themes: canUseStoryMasterThemes ? { values: storyMasterThemes.value, provenance: storyMasterThemes } : null,
    characters: { resolvedParticipants, unresolvedParticipants },
    resources: { count: resources.length, preview: resources.slice(0, 3) }
  };
}

function normalizeCharacterNameKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getLibraryIndexBookLookup() {
  if (libraryIndexBookLookupCache) {
    return libraryIndexBookLookupCache;
  }

  const libraryIndex = readJsonIfExists('generated/library-index.json');
  const byId = new Map();
  const byTitle = new Map();
  for (const book of (libraryIndex && libraryIndex.books) || []) {
    const id = String((book && book.id) || '').trim().toUpperCase();
    if (id && !byId.has(id)) {
      byId.set(id, book);
    }
    const titleKey = normalizeCharacterNameKey(book && book.title);
    if (titleKey && !byTitle.has(titleKey)) {
      byTitle.set(titleKey, book);
    }
  }

  libraryIndexBookLookupCache = { byId, byTitle };
  return libraryIndexBookLookupCache;
}

function getStoryMasterCharacterNamesForBook(book) {
  const cacheKey = String(getCanonicalBookId(book) || getBookPublicTitle(book) || '').trim().toUpperCase();
  if (storyMasterCharacterNameCache.has(cacheKey)) {
    return storyMasterCharacterNameCache.get(cacheKey) || [];
  }

  const lookup = getLibraryIndexBookLookup();
  const canonicalId = String(getCanonicalBookId(book) || '').trim().toUpperCase();
  const titleKey = normalizeCharacterNameKey(getBookPublicTitle(book));
  const libraryBook = (canonicalId && lookup.byId.get(canonicalId)) || (titleKey && lookup.byTitle.get(titleKey)) || null;
  if (!libraryBook) {
    storyMasterCharacterNameCache.set(cacheKey, []);
    return [];
  }

  const storyMasterFile = ((libraryBook && libraryBook.files) || []).find((file) => /story master\.docx$/i.test(String(file || '')));
  if (!storyMasterFile) {
    storyMasterCharacterNameCache.set(cacheKey, []);
    return [];
  }

  const absolutePath = path.join(root, 'Library', ...String(storyMasterFile).split('/'));
  if (!fs.existsSync(absolutePath)) {
    storyMasterCharacterNameCache.set(cacheKey, []);
    return [];
  }

  try {
    const zip = new AdmZip(absolutePath);
    const documentEntry = zip.getEntry('word/document.xml');
    if (!documentEntry) {
      storyMasterCharacterNameCache.set(cacheKey, []);
      return [];
    }
    const text = documentEntry.getData().toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const castLabelSchemas = [
      /\b(?:[A-Za-z'’-]+\s+){0,6}Main characters:\s*(.+?)\s+(?=(?:[A-Z][A-Za-z'’\-/ ]{2,80}:))/i,
      /\b(?:[A-Za-z'’-]+\s+){0,6}Visible Cast:\s*(.+?)\s+(?=(?:[A-Z][A-Za-z'’\-/ ]{2,80}:))/i,
      /\bCast of Characters(?:\s+[A-Za-z'’-]+){0,6}:\s*(.+?)\s+(?=(?:[A-Z][A-Za-z'’\-/ ]{2,80}:))/i
    ];

    const splitCastValues = (rawValue) => String(rawValue || '')
      .split(/;|,|\band\b/gi)
      .map((value) => String(value || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((value) => Boolean(value))
      .filter((value) => !/^(none|n\/a|not applicable)$/i.test(value));

    let names = [];
    for (const schema of castLabelSchemas) {
      const match = schema.exec(text);
      if (!match) {
        continue;
      }
      names = splitCastValues(match[1]);
      if (names.length > 0) {
        break;
      }
    }

    storyMasterCharacterNameCache.set(cacheKey, names);
    return names;
  } catch {
    storyMasterCharacterNameCache.set(cacheKey, []);
    return [];
  }
}

function resolveStoryMasterCharactersForBook(book, characterByCanonicalId = new Map()) {
  const names = getStoryMasterCharacterNamesForBook(book);
  if (names.length === 0) {
    return [];
  }

  const characters = Array.from(characterByCanonicalId.values());
  const byFullName = new Map();
  const byFirstName = new Map();
  for (const character of characters) {
    const fullNameKey = normalizeCharacterNameKey(character && character.name);
    if (fullNameKey && !byFullName.has(fullNameKey)) {
      byFullName.set(fullNameKey, character);
    }
    const firstNameKey = normalizeCharacterNameKey(String(character && character.name || '').split(' ')[0]);
    if (!firstNameKey) {
      continue;
    }
    const list = byFirstName.get(firstNameKey) || [];
    list.push(character);
    byFirstName.set(firstNameKey, list);
  }

  const resolvedCharacters = names
    .map((name) => {
      const exact = byFullName.get(normalizeCharacterNameKey(name));
      if (exact) {
        return exact;
      }
      const firstNameMatches = byFirstName.get(normalizeCharacterNameKey(String(name || '').split(' ')[0])) || [];
      return firstNameMatches.length === 1 ? firstNameMatches[0] : null;
    });
  const unresolvedNames = names.filter((name, index) => !resolvedCharacters[index]);
  if (unresolvedNames.length > 0) {
    console.warn(
      `[story master warning] book "${getCanonicalBookId(book) || getBookPublicTitle(book)}": unresolved character names: ${unresolvedNames.join(', ')}`
    );
  }

  return resolvedCharacters
    .filter((character) => Boolean(character))
    .filter((character, index, list) => {
      const key = String(character.identity && character.identity.canonicalId || character.slug || character.name || '').toUpperCase();
      return list.findIndex((entry) => String(entry.identity && entry.identity.canonicalId || entry.slug || entry.name || '').toUpperCase() === key) === index;
    });
}

function getEntityPageHref(entityType, entityId, entityName = '') {
  const safeType = toSlug(entityType || 'entity') || 'entity';
  const safeId = (toSlug(entityId || 'unknown') || 'unknown').slice(0, 48);
  const safeName = (toSlug(entityName || '') || '').slice(0, 48);
  return `entities/${safeType}/${safeName ? `${safeId}-${safeName}` : safeId}.html`;
}

function mapStatusToAvailability(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized === 'live') {
    return 'https://schema.org/InStock';
  }
  if (normalized === 'preorder' || normalized === 'pre-order') {
    return 'https://schema.org/PreOrder';
  }
  return 'https://schema.org/Discontinued';
}

function createSearchIndex(libraryIndex, amazonLookup) {
  const records = ((libraryIndex && libraryIndex.books) || []).map((book) => {
    const amazon = getAmazonRecordForBook(book, amazonLookup);
    const keywords = [
      book.id,
      book.title,
      book.series,
      book.seriesCode,
      amazon ? amazon.asin : '',
      amazon && amazon.identifiers ? amazon.identifiers.paperbackAsin : '',
      amazon && amazon.identifiers ? amazon.identifiers.hardcoverAsin : '',
      amazon && amazon.identifiers ? amazon.identifiers.kindleAsin : '',
      amazon && amazon.identifiers ? amazon.identifiers.isbn : '',
      amazon && amazon.identifiers ? amazon.identifiers.isbn10 : '',
      amazon && amazon.identifiers ? amazon.identifiers.isbn13 : ''
    ]
      .filter((value) => Boolean(value))
      .map((value) => String(value));

    return {
      type: 'book',
      id: book.id,
      title: book.title || book.id,
      series: book.series || '',
      href: getBookPageHref(book),
      asin: amazon ? amazon.asin || '' : '',
      amazonUrl: amazon ? amazon.url || '' : '',
      purchaseLinks: amazon
        ? {
            paperback: amazon.links ? amazon.links.paperback || '' : '',
            hardcover: amazon.links ? amazon.links.hardcover || '' : '',
            kindle: amazon.links ? amazon.links.kindle || '' : ''
          }
        : { paperback: '', hardcover: '', kindle: '' },
      keywords
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalRecords: records.length,
      byType: {
        books: records.length,
        characters: 0,
        relationships: 0,
        environments: 0,
        landmarks: 0,
        activities: 0,
        resources: 0
      }
    },
    records
  };
}

function createMergedBookIndex(libraryIndex, amazonLookup) {
  const records = ((libraryIndex && libraryIndex.books) || []).map((book) => {
    const amazon = getAmazonRecordForBook(book, amazonLookup);
    return {
      id: book.id,
      title: book.title || book.id,
      series: book.series || '',
      seriesCode: book.seriesCode || '',
      pageHref: getBookPageHref(book),
      folder: book.folder || '',
      files: book.files || [],
      fileTypes: book.fileTypes || [],
      amazon: amazon || null
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      recordCount: records.length,
      withAmazonDataCount: records.filter((record) => Boolean(record.amazon)).length
    },
    records
  };
}

function writeMergedBookIndex(siteRoot, mergedBookIndex) {
  const outputPath = path.join(siteRoot, 'generated', 'merged-book-index.json');
  fs.writeFileSync(outputPath, `${JSON.stringify(mergedBookIndex, null, 2)}\n`, 'utf8');
  return outputPath;
}

const experienceTemplates = {
  default: 'Character Experience',
  quietExplorer: 'Quiet Explorer',
  welcomingGuide: 'Welcoming Guide',
  tinyDiscoverer: 'Tiny Discoverer',
  memoryKeeper: 'Memory Keeper',
  gentleListener: 'Gentle Listener',
  curiousHelper: 'Curious Helper',
  communityBuilder: 'Community Builder',
  steadyCompanion: 'Steady Companion'
};

const characterExperienceProfiles = {
  spe: {
    templateKey: 'quietExplorer',
    visitorFeeling: 'listened to, thoughtful, unhurried, curious',
    arrivalHeading: 'Welcome to Spencer’s quiet corner',
    arrivalBody: 'Spencer rewards patience. This is a place to think before you choose, notice before you speak, and move at the speed of curiosity.',
    storyHeading: "Stories where you'll meet Spencer",
    friendHeading: 'Meet the people Spencer listens to',
    placeHeading: 'Walk somewhere Spencer would notice',
    discoveryHeading: 'Notice a small detail Spencer would not miss',
    discoveryLine: 'Spencer tends to find the little clue that changes how the whole moment feels.',
    nextHeading: 'Where would you like to wander next?',
    nextLine: 'Try a calmer path, a familiar friend, or a place that invites a slower look.'
  },
  ali: {
    templateKey: 'welcomingGuide',
    visitorFeeling: 'welcomed, hopeful, encouraged, included',
    arrivalHeading: 'Welcome to Alice’s welcoming world',
    arrivalBody: 'Alice tends to open the door, make room, and help the next good thing feel possible.',
    storyHeading: "Stories where you'll meet Alice",
    friendHeading: 'Meet the people Alice would invite in',
    placeHeading: 'Walk somewhere Alice would open up for you',
    discoveryHeading: 'Notice a small discovery Alice would celebrate',
    discoveryLine: 'Alice keeps an eye out for the moment when belonging becomes visible.',
    nextHeading: 'Where would you like to go after a warm welcome?',
    nextLine: 'Choose a path that feels open, gentle, or just a little braver than before.'
  },
  ben: {
    templateKey: 'tinyDiscoverer',
    visitorFeeling: 'small, delighted, close to the ground, playful',
    arrivalHeading: 'Welcome to Bentley’s low-to-the-ground world',
    arrivalBody: 'Bentley’s visit is full of tiny victories, close-up wonders, and the kind of delight you only notice when you crouch down.',
    storyHeading: "Stories where you'll meet Bentley",
    friendHeading: 'Meet the friends Bentley would point out',
    placeHeading: 'Walk somewhere small and surprising',
    discoveryHeading: 'Notice something tiny',
    discoveryLine: 'Bentley makes room for the detail that seems small until it turns into the whole story.',
    nextHeading: 'What tiny wonder would you like to find next?',
    nextLine: 'Follow the smallest clue, the softest movement, or the happiest little success.'
  },
  gpa: {
    templateKey: 'memoryKeeper',
    visitorFeeling: 'slow, comfortable, reflective, safe',
    arrivalHeading: 'Welcome to Grandpa’s slow afternoon',
    arrivalBody: 'Grandpa does not rush the visitor. He makes room for stories, pauses, memories, and a place to sit awhile.',
    storyHeading: "Stories where you'll meet Grandpa",
    friendHeading: 'Meet the people Grandpa remembers well',
    placeHeading: 'Walk somewhere Grandpa would point out a bench',
    discoveryHeading: 'Notice a memory Grandpa would tell again',
    discoveryLine: 'Grandpa notices the kind of detail that lingers long after the visit ends.',
    nextHeading: 'Where would you like to rest next?',
    nextLine: 'Choose a story, a place, or a quiet stop that gives the visit room to breathe.'
  }
};

function getCharacterExperienceProfile(character) {
  const characterName = String(character && (character.name || character.slug || character.code) || 'This friend').trim();
  const firstName = characterName.split(' ')[0];
  const key = String(character && character.code ? character.code : character && character.slug ? character.slug : '').toLowerCase();
  return characterExperienceProfiles[key] || {
    templateKey: 'default',
    visitorFeeling: 'curious, comfortable, gently invited',
    arrivalHeading: `Welcome to ${firstName}’s world`,
    arrivalBody: character.description || `${characterName} is part of the welcoming community that makes Hawkins Hollow feel like home.`,
    storyHeading: `Stories where you'll meet ${firstName}`,
    friendHeading: `Meet the people ${firstName} knows`,
    placeHeading: `Walk somewhere with ${firstName}`,
    discoveryHeading: 'Notice something small',
    discoveryLine: `${firstName} often points visitors toward the smallest detail with the biggest heart.`,
    nextHeading: 'Where would you like to wander next?',
    nextLine: 'Choose the next stop that feels easiest to step into.'
  };
}

function stripNarrationLeakagePrefix(value) {
  return String(value || '')
    .replace(/^\s*\d+[a-z]?(?:\.\d+)?(?:\s+\d+)?\s*/i, '')
    .replace(/^\s*[-:;,.]+\s*/, '')
    .replace(/\b(?:Environment|Landmark|Relationship|Character)\s+(?:Card|Sheet)\b\s*/ig, '')
    .replace(/\b(?:Environment\s+Identity|Relationship\s+Function)\b\s*:?\s*/ig, '')
    .replace(/\bVisual\s+Canon\b\s*/ig, '')
    .replace(/^\s*[\u2014\-]\s*/, '')
    .trim();
}

function isLikelyNarrationLeakage(value) {
  const text = String(value || '').trim();
  if (!text) {
    return true;
  }

  if (/^(?:\d+[a-z]?(?:\.\d+)?(?:\s+\d+)?|\d+[a-z]?\.)$/i.test(text)) {
    return true;
  }

  return /visual canon|environment card|relationship sheet|relationship function|environment identity|source document|extractor|mentions-|canonical/i.test(text);
}

function toWarmExcerpt(value, fallback, maxLength = 180) {
  const raw = String(value || '').replace(/\s+/g, ' ').trim();
  const stripped = stripNarrationLeakagePrefix(raw);
  const text = stripped.replace(/\s+/g, ' ').trim();
  if (!text || isLikelyNarrationLeakage(text)) {
    return fallback;
  }
  const firstSentenceMatch = text.match(/^(.{1,220}?[.!?])\s/);
  const firstSentence = firstSentenceMatch ? firstSentenceMatch[1] : text;
  if (!firstSentence || isLikelyNarrationLeakage(firstSentence)) {
    return fallback;
  }
  if (firstSentence.length <= maxLength) {
    return firstSentence;
  }
  return `${firstSentence.slice(0, maxLength - 1).trim()}...`;
}

function resolveCharacterExperienceAsset(character, charactersData, booksData, entityIndex, bookDiscovery = [], storyMasterIndex = null) {
  const allCharacters = (charactersData && charactersData.characters) || [];
  const graphCharacters = (entityIndex && entityIndex.byType && entityIndex.byType.characters) || [];
  const graphEnvironments = (entityIndex && entityIndex.byType && entityIndex.byType.environments) || [];
  const graphLandmarks = (entityIndex && entityIndex.byType && entityIndex.byType.landmarks) || [];
  const graphRelationships = (entityIndex && entityIndex.byType && entityIndex.byType.relationships) || [];
  const profile = getCharacterExperienceProfile(character);

  const matchedGraphCharacter = graphCharacters.find((entry) => {
    const entryId = String(entry.id || '').toLowerCase();
    const entrySlug = String(entry.slug || '').toLowerCase();
    return entryId === String(character.code || '').toLowerCase()
      || entrySlug === String(character.slug || '').toLowerCase();
  }) || null;

  const mentions = matchedGraphCharacter && matchedGraphCharacter.canon && matchedGraphCharacter.canon.mentions
    ? matchedGraphCharacter.canon.mentions
    : { characters: [], environments: [], landmarks: [] };
  const configuredNeighborhood = character && character.neighborhood ? character.neighborhood : {};
  const configuredRelatedCharacterSlugs = Array.isArray(configuredNeighborhood.relatedCharacterSlugs)
    ? configuredNeighborhood.relatedCharacterSlugs
    : [];
  const configuredRelatedPlaceNames = Array.isArray(configuredNeighborhood.relatedPlaceNames)
    ? configuredNeighborhood.relatedPlaceNames
    : [];

  const selfName = String(character.name || '').toLowerCase();
  const selfFirstName = String(character.name || '').split(' ')[0].toLowerCase();
  const characterFirstName = String(character.name || '').split(' ')[0] || 'This friend';
  const characterSlug = String(character.slug || '').toLowerCase();
  const canonicalId = String(character.identity && character.identity.canonicalId || '').toUpperCase();
  const getNeighborBlurb = (entry) => {
    const fallbackName = String(entry && entry.name ? entry.name : 'This friend').trim().split(' ')[0];
    const description = String(entry && entry.description ? entry.description : '').trim();
    return description || `${fallbackName} is part of the welcoming neighborhood that helps Hawkins Hollow feel like home.`;
  };

  const getRelationshipTag = (sourceKey) => {
    if (sourceKey === 'neighborhood') {
      return 'Neighborhood connection';
    }
    if (sourceKey === 'canon') {
      return 'Recurring story connection';
    }
    if (sourceKey === 'reciprocal') {
      return 'Mutual neighborhood connection';
    }
    return 'Neighbor to meet';
  };

  const buildPlaceVisitorBlurb = (placeName) => `${characterFirstName} often slows down at ${placeName} and notices one small detail worth sharing.`;

  const buildRelationshipVisitorBlurb = (companions) => {
    if (companions) {
      return `${characterFirstName} and ${companions} share moments that help this corner of Hawkins Hollow feel connected.`;
    }
    return `This connection helps ${characterFirstName}'s world feel steady and welcoming.`;
  };

  const toRelatedPersonFromCharacter = (entry, sourceKey) => ({
    name: entry.name,
    href: `${entry.slug}.html`,
    blurb: getNeighborBlurb(entry),
    relationshipTag: getRelationshipTag(sourceKey)
  });

  const relatedPeopleFromCanon = (mentions.characters || [])
    .filter((name) => String(name || '').trim().length > 0)
    .filter((name) => String(name).toLowerCase() !== selfName)
    .map((name) => {
      const matched = allCharacters.find((entry) => String(entry.name || '').toLowerCase() === String(name).toLowerCase());
      return matched
        ? toRelatedPersonFromCharacter(matched, 'canon')
        : {
          name,
          href: '',
          blurb: 'A friend mentioned in this character’s story world.',
          relationshipTag: getRelationshipTag('canon')
        };
    });

  const relatedPeopleFromNeighborhood = configuredRelatedCharacterSlugs
    .map((slug) => allCharacters.find((entry) => String(entry.slug || '').toLowerCase() === String(slug).toLowerCase()))
    .filter(Boolean)
    .filter((entry) => String(entry.slug || '').toLowerCase() !== characterSlug)
    .map((entry) => toRelatedPersonFromCharacter(entry, 'neighborhood'));

  const relatedPeopleFromStoryMasterParticipation = allCharacters
    .filter((entry) => String(entry.slug || '').toLowerCase() !== characterSlug)
    .filter((entry) => {
      const entryId = String(entry.identity && entry.identity.canonicalId || '').toUpperCase();
      if (!entryId) return false;
      // Check if any Story Master has both this character and the target character as resolved participants
      return (booksData.books || []).some(book => book.sourceMetadata && (book.publicAvailability?.print || book.publicAvailability?.subscription)
        && (book.characters || []).includes(canonicalId) && (book.characters || []).includes(entryId))
        || (storyMasterIndex && storyMasterIndex.records || []).some((record) => {
        const resolvedChars = [];
        for (const fieldName of ['mainCharacters', 'featuredCharacters', 'characterDependencies']) {
          const field = record.fields && record.fields[fieldName];
          if (field && Array.isArray(field.resolutions)) {
            for (const r of field.resolutions) {
              if (r.resolutionStatus === 'exact' || r.resolutionStatus === 'resolved-alias') {
                resolvedChars.push(String(r.canonicalId || '').toUpperCase());
              }
            }
          }
        }
        return resolvedChars.includes(canonicalId) && resolvedChars.includes(entryId);
      });
    })
    .map((entry) => toRelatedPersonFromCharacter(entry, 'story-master-participation'));

  // Preserve the pre-repair presentation order: reciprocal neighborhood first, then featured fallback.
  // Only Story-Master-proven people are retained; the old order is used only as presentation ordering.
  const relatedPeopleFromReciprocalNeighborhood = allCharacters
    .filter((entry) => String(entry.slug || '').toLowerCase() !== characterSlug)
    .filter((entry) => {
      const related = entry.neighborhood && Array.isArray(entry.neighborhood.relatedCharacterSlugs)
        ? entry.neighborhood.relatedCharacterSlugs
        : [];
      return related.some((slug) => String(slug || '').toLowerCase() === characterSlug);
    })
    .map((entry) => toRelatedPersonFromCharacter(entry, 'reciprocal'));

  const relatedPeopleFromFeaturedFallback = allCharacters
    .filter((entry) => String(entry.slug || '').toLowerCase() !== characterSlug)
    .filter((entry) => entry.featured)
    .sort((a, b) => Number(a.sortOrder || 9999) - Number(b.sortOrder || 9999))
    .map((entry) => toRelatedPersonFromCharacter(entry, 'fallback'));

  const mergeUniqueByName = (primaryList, secondaryList, maxItems) => {
    const seen = new Set();
    const merged = [];
    for (const item of [...primaryList, ...secondaryList]) {
      const key = String(item && item.name ? item.name : '').trim().toLowerCase();
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(item);
      if (merged.length >= maxItems) {
        break;
      }
    }
    return merged;
  };

  const mergeManyUniqueByName = (lists, maxItems) => {
    const seen = new Set();
    const merged = [];
    for (const list of lists) {
      for (const item of list) {
        const key = String(item && item.name ? item.name : '').trim().toLowerCase();
        if (!key || seen.has(key)) {
          continue;
        }
        seen.add(key);
        merged.push(item);
        if (merged.length >= maxItems) {
          return merged;
        }
      }
    }
    return merged;
  };

  const relatedPeopleFromOldPresentationOrder = mergeManyUniqueByName([
    relatedPeopleFromReciprocalNeighborhood,
    relatedPeopleFromFeaturedFallback
  ], 24).filter((person) => {
    const personId = String(person.name || '').toLowerCase();
    return relatedPeopleFromStoryMasterParticipation.some((p) => String(p.name || '').toLowerCase() === personId);
  });

  const placeLookup = new Map();
  for (const place of [...graphEnvironments, ...graphLandmarks]) {
    const key = String(place.name || '').toLowerCase();
    if (!placeLookup.has(key)) {
      placeLookup.set(key, place);
    }
  }

  const normalizedCharacterMentions = (value) => (Array.isArray(value) ? value : [])
    .map((name) => String(name || '').trim().toLowerCase())
    .filter((name) => name.length > 0);

  const relatedPlacesFromCharacterMentions = [...graphEnvironments, ...graphLandmarks]
    .filter((place) => {
      const placeMentions = place && place.mentions ? place.mentions : {};
      const characters = normalizedCharacterMentions(placeMentions.characters);
      return characters.includes(selfName)
        || characters.includes(selfFirstName)
        || characters.some((name) => name.includes(selfFirstName));
    })
    .map((place) => {
      const href = place.entityPageHref || place.href || '';
      return {
        name: place.name || 'A familiar place',
        href: href ? `../${href}` : '../map.html',
        kind: place.type === 'landmark' ? 'Landmark' : 'Place',
        image: getPlaceArtworkPathByName(place.name || '', place.type === 'landmark' ? 'Landmark' : 'Place'),
        blurb: buildPlaceVisitorBlurb(place.name || 'this place')
      };
    });

  const relatedPlacesFromCanon = [...(mentions.environments || []), ...(mentions.landmarks || [])]
    .filter((name) => String(name || '').trim().length > 0)
    .map((name) => {
      const matched = placeLookup.get(String(name).toLowerCase());
      if (matched) {
        const href = matched.entityPageHref || matched.href || '';
        return {
          name: matched.name || name,
          href: href ? `../${href}` : '',
          kind: matched.type === 'landmark' ? 'Landmark' : 'Place',
          image: getPlaceArtworkPathByName(matched.name || name, matched.type === 'landmark' ? 'Landmark' : 'Place'),
          blurb: buildPlaceVisitorBlurb(matched.name || name)
        };
      }
      return {
        name,
        href: '../map.html',
        kind: 'Place',
        image: getPlaceArtworkPathByName(name, 'Place'),
        blurb: buildPlaceVisitorBlurb(name)
      };
    });

  const relatedPlacesFromNeighborhood = configuredRelatedPlaceNames
    .filter((name) => String(name || '').trim().length > 0)
    .map((name) => {
      const matched = placeLookup.get(String(name).toLowerCase());
      if (matched) {
        const href = matched.entityPageHref || matched.href || '';
        return {
          name: matched.name || name,
          href: href ? `../${href}` : '',
          kind: matched.type === 'landmark' ? 'Landmark' : 'Place',
          image: getPlaceArtworkPathByName(matched.name || name, matched.type === 'landmark' ? 'Landmark' : 'Place'),
          blurb: buildPlaceVisitorBlurb(matched.name || name)
        };
      }
      return {
        name,
        href: '../map.html',
        kind: 'Place',
        image: getPlaceArtworkPathByName(name, 'Place'),
        blurb: buildPlaceVisitorBlurb(name)
      };
    });

  const featuredStories = bookDiscovery;
  const relatedPeopleAll = mergeManyUniqueByName([
    relatedPeopleFromNeighborhood,
    relatedPeopleFromCanon,
    relatedPeopleFromOldPresentationOrder
  ], 24);

  const relatedPeopleBySlug = relatedPeopleAll
    .map((person) => {
      const href = String(person && person.href ? person.href : '');
      const slug = href.replace(/\.html$/i, '').trim().toLowerCase();
      if (!slug) {
        return null;
      }
      return allCharacters.find((entry) => String(entry.slug || '').toLowerCase() === slug) || null;
    })
    .filter(Boolean);

  const relatedPlacesFromPeopleNeighborhoods = relatedPeopleBySlug
    .flatMap((entry) => (entry.neighborhood && Array.isArray(entry.neighborhood.relatedPlaceNames)
      ? entry.neighborhood.relatedPlaceNames
      : []))
    .filter((name) => String(name || '').trim().length > 0)
    .map((name) => {
      const matched = placeLookup.get(String(name).toLowerCase());
      if (matched) {
        const href = matched.entityPageHref || matched.href || '';
        return {
          name: matched.name || name,
          href: href ? `../${href}` : '../map.html',
          kind: matched.type === 'landmark' ? 'Landmark' : 'Place',
          image: getPlaceArtworkPathByName(matched.name || name, matched.type === 'landmark' ? 'Landmark' : 'Place'),
          blurb: buildPlaceVisitorBlurb(matched.name || name)
        };
      }
      return {
        name,
        href: '../map.html',
        kind: 'Place',
        image: getPlaceArtworkPathByName(name, 'Place'),
        blurb: buildPlaceVisitorBlurb(name)
      };
    });

  const relatedPlacesAll = mergeManyUniqueByName([
    relatedPlacesFromNeighborhood,
    relatedPlacesFromCanon,
    relatedPlacesFromCharacterMentions
  ], 24);

  const relatedRelationshipsAll = graphRelationships
    .filter((relationship) => {
      const relationshipMentions = relationship && relationship.mentions ? relationship.mentions : {};
      const characters = normalizedCharacterMentions(relationshipMentions.characters);
      return characters.includes(selfName)
        || characters.includes(selfFirstName)
        || characters.some((name) => name.includes(selfFirstName));
    })
    .map((relationship) => {
      const mentionedCharacters = (relationship.mentions && Array.isArray(relationship.mentions.characters)
        ? relationship.mentions.characters
        : [])
        .filter((name) => String(name || '').trim().length > 0);
      const companions = mentionedCharacters
        .filter((name) => String(name).toLowerCase() !== selfName)
        .join(', ');
      const companionText = companions
        ? `Often seen with ${companions}.`
        : 'A meaningful neighborhood connection.';
      const relationshipStory = buildRelationshipVisitorBlurb(companions);
      return {
        name: relationship.name || relationship.id,
        href: relationship.entityPageHref ? `../${relationship.entityPageHref}` : (relationship.href ? `../${relationship.href}` : ''),
        blurb: relationshipStory,
        relationshipTag: 'Shared connection'
      };
    })
    .slice(0, 24);

  const relatedStoriesAll = featuredStories;
  const relatedStoriesPreview = relatedStoriesAll.slice(0, 6);
  const relatedPeoplePreview = relatedPeopleAll.slice(0, 6);
  const relatedPlacesPreview = relatedPlacesAll.slice(0, 6);
  const relatedRelationshipsPreview = relatedRelationshipsAll.slice(0, 3);

  return {
    canonicalId: getCanonicalBookId({ code: character.code, id: character.code }),
    mode: profile.templateKey,
    series: 'characters',
    character,
    experienceType: profile.templateKey,
    visitorFeeling: profile.visitorFeeling,
    profile,
    relatedPeople: relatedPeoplePreview,
    relatedPeoplePreview,
    relatedPeopleAll,
    relatedPlaces: relatedPlacesPreview,
    relatedPlacesPreview,
    relatedPlacesAll,
    relatedStories: relatedStoriesPreview,
    relatedStoriesPreview,
    relatedStoriesAll,
    relatedRelationshipsPreview,
    relatedRelationshipsAll,
    sourceDocument: matchedGraphCharacter && matchedGraphCharacter.canon ? matchedGraphCharacter.canon.sourceDocument : null,
    description: character.description || '',
    heroImage: character.heroImage || '',
    bookDiscovery
  };
}

function createEntityIndex(
  mergedBookIndex,
  charactersData,
  characterCanonIndex,
  worldCanonIndex,
  resourcesData,
  libraryScan,
  authorityRegistry
) {
  const files = (libraryScan && libraryScan.files) || [];
  const sourceDocumentsByType = {
    characters: files.filter((file) => file.category === 'Characters').map((file) => file.path),
    relationships: files.filter((file) => file.category === 'Relationships').map((file) => file.path),
    environments: files.filter((file) => file.category === 'Environments').map((file) => file.path),
    landmarks: files.filter((file) => file.category === 'Landmarks').map((file) => file.path),
    resources: files.filter((file) => file.category === 'Ribbons').map((file) => file.path)
  };

  const books = ((mergedBookIndex && mergedBookIndex.records) || []).map((record) => ({
    type: 'book',
    id: record.id,
    name: record.title,
    href: record.pageHref,
    entityPageHref: getEntityPageHref('book', record.id, record.title),
    series: record.series,
    seriesCode: record.seriesCode,
    sources: {
      libraryFolder: record.folder,
      amazonRecordId: record.amazon ? record.amazon.id : null
    },
    purchaseLinks: record.amazon && record.amazon.links
      ? {
          paperback: record.amazon.links.paperback || '',
          hardcover: record.amazon.links.hardcover || '',
          kindle: record.amazon.links.kindle || ''
        }
      : { paperback: '', hardcover: '', kindle: '' },
    identifiers: record.amazon && record.amazon.identifiers
      ? {
          asin: record.amazon.asin || '',
          paperbackAsin: record.amazon.identifiers.paperbackAsin || '',
          hardcoverAsin: record.amazon.identifiers.hardcoverAsin || '',
          kindleAsin: record.amazon.identifiers.kindleAsin || '',
          isbn: record.amazon.identifiers.isbn || '',
          isbn10: record.amazon.identifiers.isbn10 || '',
          isbn13: record.amazon.identifiers.isbn13 || ''
        }
      : {}
  }));

  const characterCanonLookup = new Map();
  for (const record of (characterCanonIndex && characterCanonIndex.records) || []) {
    if (record && record.id) {
      characterCanonLookup.set(String(record.id).toLowerCase(), record);
    }
    if (record && record.slug) {
      characterCanonLookup.set(String(record.slug).toLowerCase(), record);
    }
  }

  const characters = ((charactersData && charactersData.characters) || []).map((character) => {
    const code = character.code || '';
    const matchedSourceDocs = sourceDocumentsByType.characters.filter((docPath) => {
      const fileName = path.basename(docPath).toLowerCase();
      return code && (fileName.startsWith(`${code.toLowerCase()} `) || fileName.startsWith(`${code.toLowerCase()}-`));
    });
    const canon = characterCanonLookup.get(String(character.code || '').toLowerCase())
      || characterCanonLookup.get(String(character.slug || '').toLowerCase())
      || null;

    const entityHref = getEntityPageHref('character', character.code || character.slug, character.name);
    return {
      type: 'character',
      id: character.code || character.slug,
      slug: character.slug,
      identity: character.identity,
      name: character.name,
      description: character.description || '',
      heroImage: character.heroImage || '',
      role: character.role || '',
      href: entityHref,
      entityPageHref: entityHref,
      legacyHref: `characters/${character.slug}.html`,
      published: character.published === true,
      sourceDocuments: matchedSourceDocs,
      canon: canon
        ? {
            sourceDocument: canon.sourceDocument,
            textExcerpt: canon.textExcerpt || '',
            mentions: canon.mentions || { characters: [], environments: [], landmarks: [] }
          }
        : null
    };
  });

  const sourceObjectsByFile = {
    'generated/world-canon-index.json': worldCanonIndex || {}
  };

  const selectedRelationshipSource = selectEntitySourceRecords('relationships', authorityRegistry, sourceObjectsByFile);
  const selectedEnvironmentSource = selectEntitySourceRecords('environments', authorityRegistry, sourceObjectsByFile);

  const relationships = selectedRelationshipSource.records
    .map((relationship) => ({
      ...relationship,
      type: 'relationship',
      href: getEntityPageHref('relationship', relationship.id, relationship.name),
      entityPageHref: getEntityPageHref('relationship', relationship.id, relationship.name)
    }));

  const environments = selectedEnvironmentSource.records
    .map((environment) => {
      const isFarmhouseExterior = String(environment.id || '').trim().toUpperCase() === 'ENV-0032';
      const approvedImage = isFarmhouseExterior
        ? getPlaceArtworkPathByName(environment.name, 'Place')
        : '';
      if (isFarmhouseExterior && !approvedImage) {
        throw new Error('Missing approved public artwork for ENV-0032 Farmhouse Exterior.');
      }

      return {
        ...environment,
        ...(isFarmhouseExterior ? { image: approvedImage } : {}),
        type: 'environment',
        href: getEntityPageHref('environment', environment.id, environment.name),
        entityPageHref: getEntityPageHref('environment', environment.id, environment.name)
      };
    });

  const landmarks = ((worldCanonIndex && worldCanonIndex.byType && worldCanonIndex.byType.landmarks) || [])
    .map((landmark) => ({
      ...landmark,
      type: 'landmark',
      href: getEntityPageHref('landmark', landmark.id, landmark.name),
      entityPageHref: getEntityPageHref('landmark', landmark.id, landmark.name)
    }));

  const resources = ((resourcesData && resourcesData.resources) || []).map((resource, index) => ({
    type: 'resource',
    id: resource.id || resource.slug || `resource-${index + 1}`,
    name: resource.name || resource.title || resource.slug || `Resource ${index + 1}`,
    href: getEntityPageHref('resource', resource.id || resource.slug || `resource-${index + 1}`, resource.title || resource.name || resource.slug || ''),
    entityPageHref: getEntityPageHref('resource', resource.id || resource.slug || `resource-${index + 1}`, resource.title || resource.name || resource.slug || ''),
    ...resource
  }));

  const activities = [];

  const byType = {
    books,
    characters,
    relationships,
    environments,
    landmarks,
    activities,
    resources
  };

  const entities = [
    ...books,
    ...characters,
    ...relationships,
    ...environments,
    ...landmarks,
    ...activities,
    ...resources
  ];

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalEntities: entities.length,
      byType: {
        books: books.length,
        characters: characters.length,
        relationships: relationships.length,
        environments: environments.length,
        landmarks: landmarks.length,
        activities: activities.length,
        resources: resources.length
      }
    },
    canonicalAuthoritySelection: {
      relationships: {
        authority: selectedRelationshipSource.authority,
        source: selectedRelationshipSource.activeSource
      },
      environments: {
        authority: selectedEnvironmentSource.authority,
        source: selectedEnvironmentSource.activeSource
      }
    },
    sourceDocumentsByType,
    byType,
    entities
  };
}

function writeEntityIndex(siteRoot, entityIndex) {
  const outputPath = path.join(siteRoot, 'generated', 'entity-index.json');
  fs.writeFileSync(outputPath, `${JSON.stringify(entityIndex, null, 2)}\n`, 'utf8');
  return outputPath;
}

function createSearchIndexFromEntityIndex(entityIndex, freebieDiscoveryRecords = [], freebieSearchVocabulary = {}) {
  const records = [];
  const freebieIds = new Set((freebieDiscoveryRecords || []).map((record) => String(record.canonicalId || '').toUpperCase()));

  for (const book of (entityIndex.byType && entityIndex.byType.books) || []) {
    if (freebieIds.has(String(book.id || '').toUpperCase())) continue;
    records.push({
      type: 'book',
      id: book.id,
      title: book.name,
      series: book.series || '',
      href: book.href || '',
      asin: book.identifiers && book.identifiers.asin ? book.identifiers.asin : '',
      amazonUrl: book.purchaseLinks && book.purchaseLinks.paperback ? book.purchaseLinks.paperback : '',
      purchaseLinks: book.purchaseLinks || { paperback: '', hardcover: '', kindle: '' },
      keywords: [
        book.id,
        book.name,
        book.series,
        book.seriesCode,
        book.identifiers ? book.identifiers.asin : '',
        book.identifiers ? book.identifiers.paperbackAsin : '',
        book.identifiers ? book.identifiers.hardcoverAsin : '',
        book.identifiers ? book.identifiers.kindleAsin : '',
        book.identifiers ? book.identifiers.isbn : '',
        book.identifiers ? book.identifiers.isbn10 : '',
        book.identifiers ? book.identifiers.isbn13 : ''
      ]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const character of (entityIndex.byType && entityIndex.byType.characters) || []) {
    records.push({
      type: 'character',
      id: character.id,
      title: character.name,
      series: 'Characters',
      href: character.legacyHref || character.href || '',
      asin: '',
      amazonUrl: '',
      purchaseLinks: { paperback: '', hardcover: '', kindle: '' },
      keywords: [
        character.id,
        character.slug,
        character.name,
        character.role,
        character.legacyHref,
        ...(character.canon && character.canon.mentions ? character.canon.mentions.characters || [] : []),
        ...(character.canon && character.canon.mentions ? character.canon.mentions.environments || [] : []),
        ...(character.canon && character.canon.mentions ? character.canon.mentions.landmarks || [] : [])
      ]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const relationship of (entityIndex.byType && entityIndex.byType.relationships) || []) {
    records.push({
      type: 'relationship',
      id: relationship.id,
      title: relationship.name,
      series: 'Relationships',
      href: relationship.href || relationship.entityPageHref || '',
      asin: '',
      amazonUrl: '',
      purchaseLinks: { paperback: '', hardcover: '', kindle: '' },
      keywords: [
        relationship.id,
        relationship.name,
        ...(relationship.mentions ? relationship.mentions.characters || [] : []),
        ...(relationship.mentions ? relationship.mentions.environments || [] : []),
        ...(relationship.mentions ? relationship.mentions.landmarks || [] : [])
      ]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const environment of (entityIndex.byType && entityIndex.byType.environments) || []) {
    records.push({
      type: 'environment',
      id: environment.id,
      title: environment.name,
      series: 'Environments',
      href: environment.href || environment.entityPageHref || '',
      asin: '',
      amazonUrl: '',
      purchaseLinks: { paperback: '', hardcover: '', kindle: '' },
      keywords: [
        environment.id,
        environment.slug,
        environment.name,
        ...(environment.mentions ? environment.mentions.characters || [] : []),
        ...(environment.mentions ? environment.mentions.environments || [] : []),
        ...(environment.mentions ? environment.mentions.landmarks || [] : [])
      ]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const landmark of (entityIndex.byType && entityIndex.byType.landmarks) || []) {
    records.push({
      type: 'landmark',
      id: landmark.id,
      title: landmark.name,
      series: 'Landmarks',
      href: landmark.href || landmark.entityPageHref || '',
      asin: '',
      amazonUrl: '',
      purchaseLinks: { paperback: '', hardcover: '', kindle: '' },
      keywords: [
        landmark.id,
        landmark.slug,
        landmark.name,
        ...(landmark.mentions ? landmark.mentions.characters || [] : []),
        ...(landmark.mentions ? landmark.mentions.environments || [] : []),
        ...(landmark.mentions ? landmark.mentions.landmarks || [] : [])
      ]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const resource of (entityIndex.byType && entityIndex.byType.resources) || []) {
    records.push({
      type: 'resource',
      id: resource.id,
      title: resource.name,
      series: 'Resources',
      href: resource.href || resource.entityPageHref || (resource.slug ? `${resource.slug}.html` : ''),
      asin: '',
      amazonUrl: '',
      purchaseLinks: { paperback: '', hardcover: '', kindle: '' },
      keywords: [resource.id, resource.slug, resource.name, resource.description]
        .filter((value) => Boolean(value))
        .map((value) => String(value))
    });
  }

  for (const freebie of freebieDiscoveryRecords || []) {
    records.push(createFreebieSearchIndexRecord(freebie));
  }

  records.push(
    {
      type: 'page',
      id: 'storybook-shelf',
      title: 'Storybook Shelf',
      series: 'Storybooks',
      href: 'storybook-shelf.html',
      keywords: ['books', 'read aloud', 'stories']
    },
    {
      type: 'page',
      id: 'resources',
      title: 'Resources',
      series: 'Family Resources',
      href: 'resources.html',
      keywords: ['family activities', 'resources', 'songs', 'nursery rhymes']
    }
  );

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalRecords: records.length,
      byType: {
        books: Math.max(0, ((entityIndex.byType && entityIndex.byType.books) || []).length - freebieIds.size),
        characters: ((entityIndex.byType && entityIndex.byType.characters) || []).length,
        relationships: ((entityIndex.byType && entityIndex.byType.relationships) || []).length,
        environments: ((entityIndex.byType && entityIndex.byType.environments) || []).length,
        landmarks: ((entityIndex.byType && entityIndex.byType.landmarks) || []).length,
        activities: ((entityIndex.byType && entityIndex.byType.activities) || []).length,
        resources: ((entityIndex.byType && entityIndex.byType.resources) || []).length,
        songs: (freebieDiscoveryRecords || []).filter((record) => record.contentType === 'song').length,
        nurseryRhymes: (freebieDiscoveryRecords || []).filter((record) => record.contentType === 'rhyme').length,
        pages: 2
      }
    },
    freebieSearch: {
      vocabulary: freebieSearchVocabulary
    },
    records
  };
}

function normalizeEntityKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function createEntityGraph(entityIndex) {
  const entities = (entityIndex && entityIndex.entities) || [];
  const nodes = entities.map((entity) => ({
    id: `${entity.type}:${entity.id}`,
    entityType: entity.type,
    entityId: entity.id,
    name: entity.name || entity.title || entity.id,
    href: entity.entityPageHref || entity.href || '',
    provenance: {
      sourceDocuments: entity.sourceDocuments || (entity.sourceDocument ? [entity.sourceDocument] : []),
      sourceDocument: entity.sourceDocument || (entity.canon ? entity.canon.sourceDocument : null)
    }
  }));

  const byTypeAndName = new Map();
  for (const entity of entities) {
    const type = entity.type;
    const keys = [entity.name, entity.title, entity.id, entity.slug]
      .filter((value) => Boolean(value))
      .map((value) => normalizeEntityKey(value));
    for (const key of keys) {
      const mapKey = `${type}:${key}`;
      if (!byTypeAndName.has(mapKey)) {
        byTypeAndName.set(mapKey, []);
      }
      byTypeAndName.get(mapKey).push(entity);
    }
  }

  const edges = [];
  const unresolvedMentions = [];
  const seenEdgeKeys = new Set();

  function addMentionEdges(sourceEntity, mentionedNames, targetType, relationshipType, sourceDocument) {
    for (const mention of mentionedNames || []) {
      const key = normalizeEntityKey(mention);
      const candidates = byTypeAndName.get(`${targetType}:${key}`) || [];
      if (candidates.length === 0) {
        unresolvedMentions.push({
          from: `${sourceEntity.type}:${sourceEntity.id}`,
          targetType,
          mention,
          provenance: {
            sourceArtifact: 'generated/entity-index.json',
            sourceDocument: sourceDocument || null,
            extractor: 'canon-mention-match-v1'
          }
        });
        continue;
      }

      for (const targetEntity of candidates) {
        const edgeKey = `${sourceEntity.type}:${sourceEntity.id}->${targetEntity.type}:${targetEntity.id}:${relationshipType}`;
        if (seenEdgeKeys.has(edgeKey)) {
          continue;
        }
        seenEdgeKeys.add(edgeKey);

        edges.push({
          id: `EDGE-${String(edges.length + 1).padStart(6, '0')}`,
          from: `${sourceEntity.type}:${sourceEntity.id}`,
          to: `${targetEntity.type}:${targetEntity.id}`,
          relationshipType,
          mention,
          provenance: {
            sourceArtifact: 'generated/entity-index.json',
            sourceDocument: sourceDocument || null,
            extractor: 'canon-mention-match-v1'
          }
        });
      }
    }
  }

  for (const character of (entityIndex.byType && entityIndex.byType.characters) || []) {
    const mentions = character.canon && character.canon.mentions ? character.canon.mentions : null;
    const sourceDocument = character.canon ? character.canon.sourceDocument : null;
    if (!mentions) {
      continue;
    }

    addMentionEdges(character, mentions.characters, 'character', 'mentions-character', sourceDocument);
    addMentionEdges(character, mentions.environments, 'environment', 'mentions-environment', sourceDocument);
    addMentionEdges(character, mentions.landmarks, 'landmark', 'mentions-landmark', sourceDocument);
  }

  for (const relationship of (entityIndex.byType && entityIndex.byType.relationships) || []) {
    const mentions = relationship.mentions || null;
    const sourceDocument = relationship.sourceDocument || null;
    if (!mentions) {
      continue;
    }

    addMentionEdges(relationship, mentions.characters, 'character', 'mentions-character', sourceDocument);
    addMentionEdges(relationship, mentions.environments, 'environment', 'mentions-environment', sourceDocument);
    addMentionEdges(relationship, mentions.landmarks, 'landmark', 'mentions-landmark', sourceDocument);
  }

  for (const environment of (entityIndex.byType && entityIndex.byType.environments) || []) {
    const mentions = environment.mentions || null;
    const sourceDocument = environment.sourceDocument || null;
    if (!mentions) {
      continue;
    }

    addMentionEdges(environment, mentions.characters, 'character', 'mentions-character', sourceDocument);
    addMentionEdges(environment, mentions.landmarks, 'landmark', 'mentions-landmark', sourceDocument);
  }

  for (const landmark of (entityIndex.byType && entityIndex.byType.landmarks) || []) {
    const mentions = landmark.mentions || null;
    const sourceDocument = landmark.sourceDocument || null;
    if (!mentions) {
      continue;
    }

    addMentionEdges(landmark, mentions.characters, 'character', 'mentions-character', sourceDocument);
    addMentionEdges(landmark, mentions.environments, 'environment', 'mentions-environment', sourceDocument);
  }

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      unresolvedMentionCount: unresolvedMentions.length
    },
    nodes,
    edges,
    unresolvedMentions
  };
}

function writeEntityGraph(siteRoot, entityGraph) {
  const outputPath = path.join(siteRoot, 'generated', 'entity-graph.json');
  fs.writeFileSync(outputPath, `${JSON.stringify(entityGraph, null, 2)}\n`, 'utf8');
  return outputPath;
}

function writeSearchIndex(siteRoot, searchIndex) {
  const outputPath = path.join(siteRoot, 'generated', 'search-index.json');
  fs.writeFileSync(outputPath, `${JSON.stringify(searchIndex, null, 2)}\n`, 'utf8');
  return outputPath;
}

function getEntitiesForType(entityIndex, type) {
  const byType = (entityIndex && entityIndex.byType) || {};
  if (type === 'book') {
    return byType.books || [];
  }
  if (type === 'character') {
    return byType.characters || [];
  }
  if (type === 'relationship') {
    return byType.relationships || [];
  }
  if (type === 'environment') {
    return byType.environments || [];
  }
  if (type === 'landmark') {
    return byType.landmarks || [];
  }
  if (type === 'resource') {
    return byType.resources || [];
  }
  if (type === 'activity') {
    return byType.activities || [];
  }
  return [];
}

function getEntityByTypeAndId(entityIndex, type, id) {
  const collection = getEntitiesForType(entityIndex, type);
  const normalizedId = String(id || '').toLowerCase();
  return collection.find((entry) => String(entry && entry.id ? entry.id : '').toLowerCase() === normalizedId) || null;
}

function normalizeEntityLabel(value, fallback = '') {
  let label = String(value || fallback || '').replace(/\s+/g, ' ').trim();
  if (!label) {
    return String(fallback || 'Entity');
  }

  label = label
    .replace(/^~\$+/, '')
    .replace(/^(?:\d+[a-z]?(?:\.\d+)?[.)]?\s+)+/i, '')
    .trim();

  const cardIndex = label.search(/\sCard\s/i);
  if (cardIndex > 0) {
    label = label.slice(0, cardIndex).trim();
  }

  const markerPatterns = [
    /\sLandmark Identity:/i,
    /\sEnvironment Identity:/i,
    /\sRelationship Function:/i,
    /\sStory Function:/i
  ];
  for (const pattern of markerPatterns) {
    const markerIndex = label.search(pattern);
    if (markerIndex > 0) {
      label = label.slice(0, markerIndex).trim();
    }
  }

  if (!label) {
    label = String(fallback || 'Entity');
  }

  if (label.length > 120) {
    label = `${label.slice(0, 117).trimEnd()}...`;
  }

  return label;
}

function renderUniversalEntityPage(
  entity,
  entityIndex,
  entityGraph,
  site,
  nav,
  config,
  banners,
  freebiePageAssociations = null,
  canonicalBookRouteRegistry = null
) {
  const nodeId = `${entity.type}:${entity.id}`;
  const entityEligibility = getPublicSurfaceEligibility({ entity });
  const entityLabel = normalizeEntityLabel(entity.name || entity.title || entity.id, entity.id);
  const publicCharacter = entity.type === 'character'
    ? (readJson('data/characters.json').characters || [])
      .find((character) => character.published === true && character.slug === entity.slug)
    : null;
  const entityDescription = getEntityMetaDescription(publicCharacter
    ? { ...entity, description: publicCharacter.description }
    : entity);
  const nodeMap = new Map(((entityGraph && entityGraph.nodes) || []).map((node) => [node.id, node]));
  const getPrimaryEntityHref = (type, id, fallback = '') => {
    const relatedEntity = getEntityByTypeAndId(entityIndex, type, id);
    if (!relatedEntity) return fallback;
    if (type === 'book') return getCanonicalBookRoute(relatedEntity, canonicalBookRouteRegistry);
    if (type === 'character' && relatedEntity.slug) return `characters/${relatedEntity.slug}.html`;
    return relatedEntity.entityPageHref || relatedEntity.href || fallback;
  };
  const toPageRelativeHref = (href) => {
    const target = String(href || '');
    if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) return target;
    const suffixIndex = target.search(/[?#]/);
    const targetPath = suffixIndex === -1 ? target : target.slice(0, suffixIndex);
    const suffix = suffixIndex === -1 ? '' : target.slice(suffixIndex);
    if (!targetPath) return target;
    const pageRoute = entity.entityPageHref
      || getEntityPageHref(entity.type, entity.id, entity.name || entity.title || '');
    const relativePath = path.posix.relative(
      path.posix.dirname(String(pageRoute).replace(/\\/g, '/')),
      targetPath.replace(/\\/g, '/').replace(/^\/+/, '')
    );
    return `${relativePath || path.posix.basename(targetPath)}${suffix}`;
  };
  const edges = ((entityGraph && entityGraph.edges) || []).filter(
    (edge) => edge.from === nodeId || edge.to === nodeId
  );

  const identityRows = [
    `<p><strong>Entity Type:</strong> ${entity.type}</p>`,
    `<p><strong>Entity ID:</strong> ${entity.id}</p>`
  ];
  if (entity.series) {
    identityRows.push(`<p><strong>Series:</strong> ${entity.series}</p>`);
  }
  if (entity.legacyHref) {
    const legacyTargetPath = path.join(buildDir, entity.legacyHref);
    if (fs.existsSync(legacyTargetPath)) {
      identityRows.push(`<p><a class="button" href="../../${entity.legacyHref}">Open Legacy Character Page</a></p>`);
    }
  }

  const storyText = entity.canon && entity.canon.textExcerpt
    ? entity.canon.textExcerpt
    : entity.textExcerpt || entity.description || '';

  const connectionsHtml = edges.length === 0
    ? '<p>No typed connections are available yet for this entity.</p>'
    : `<ul>${edges.slice(0, 60).map((edge) => {
      const isOutgoing = edge.from === nodeId;
      const otherNodeId = isOutgoing ? edge.to : edge.from;
      const otherNode = nodeMap.get(otherNodeId);
      const label = otherNode
        ? `${normalizeEntityLabel(otherNode.name || otherNode.entityId, otherNode.entityId)} (${otherNode.entityType})`
        : otherNodeId;
      const href = otherNode
        ? getPrimaryEntityHref(otherNode.entityType, otherNode.entityId, otherNode.href)
        : '';
      const link = href ? `<a href="${toPageRelativeHref(href)}">${label}</a>` : label;
      const sourceDoc = edge.provenance && edge.provenance.sourceDocument
        ? `<code>${edge.provenance.sourceDocument}</code>`
        : 'unknown source';
      return `<li>${isOutgoing ? 'From' : 'To'} ${link} via <strong>${edge.relationshipType}</strong> (${sourceDoc})</li>`;
    }).join('')}</ul>`;

  const resourceLinks = [];
  resourceLinks.push('<a class="button" href="../../map.html">Open the Map of Hawkins Hollow</a>');
  if (entity.type === 'book' && entity.purchaseLinks) {
    if (entity.purchaseLinks.paperback) {
      resourceLinks.push(`<a class="button" href="${entity.purchaseLinks.paperback}" target="_blank" rel="noopener noreferrer">Buy Paperback</a>`);
    }
    if (entity.purchaseLinks.hardcover) {
      resourceLinks.push(`<a class="button" href="${entity.purchaseLinks.hardcover}" target="_blank" rel="noopener noreferrer">Buy Hardcover</a>`);
    }
    if (entity.purchaseLinks.kindle) {
      resourceLinks.push(`<a class="button" href="${entity.purchaseLinks.kindle}" target="_blank" rel="noopener noreferrer">Buy Kindle</a>`);
    }
  }
  if (entity.href) {
    resourceLinks.push(`<a class="button" href="../../${entity.href}">Open Primary Entity Destination</a>`);
  }
  if (resourceLinks.length === 0) {
    resourceLinks.push('<p>No direct resources are mapped for this entity yet.</p>');
  }

  const connectedCandidates = [];
  const seenConnectionIds = new Set();
  for (const edge of edges) {
    const otherNodeId = edge.from === nodeId ? edge.to : edge.from;
    if (!otherNodeId || seenConnectionIds.has(otherNodeId)) {
      continue;
    }
    seenConnectionIds.add(otherNodeId);
    const otherNode = nodeMap.get(otherNodeId);
    if (!otherNode) {
      continue;
    }
    connectedCandidates.push({
      id: otherNode.entityId,
      name: normalizeEntityLabel(otherNode.name || otherNode.entityId, otherNode.entityId),
      type: otherNode.entityType,
      entityPageHref: getPrimaryEntityHref(otherNode.entityType, otherNode.entityId, otherNode.href),
      excerpt: (getEntityByTypeAndId(entityIndex, otherNode.entityType, otherNode.entityId) || {}).textExcerpt || '',
      description: (getEntityByTypeAndId(entityIndex, otherNode.entityType, otherNode.entityId) || {}).description || '',
      coverImage: (getEntityByTypeAndId(entityIndex, otherNode.entityType, otherNode.entityId) || {}).coverImage || ''
    });
  }

  const continueExploring = connectedCandidates.length > 0
    ? connectedCandidates.slice(0, 8)
    : getEntitiesForType(entityIndex, entity.type)
      .filter((candidate) => candidate.id !== entity.id)
      .slice(0, 8);

  const isPlaceLikeEntity = entity.type === 'environment' || entity.type === 'landmark';
  const placeNeighborCandidates = [];
  if (isPlaceLikeEntity) {
    const seenNeighborIds = new Set();
    const addNeighbor = (candidate) => {
      if (!candidate || candidate.type !== 'character' || !candidate.id || seenNeighborIds.has(candidate.id)) {
        return;
      }
      seenNeighborIds.add(candidate.id);
      const character = getEntityByTypeAndId(entityIndex, 'character', candidate.id);
      placeNeighborCandidates.push({
        ...candidate,
        description: character?.description || candidate.description || '',
        heroImage: character?.heroImage || ''
      });
    };

    connectedCandidates.forEach(addNeighbor);

    const relationshipNodeIds = [];
    for (const edge of edges) {
      const otherNodeId = edge.from === nodeId ? edge.to : edge.from;
      const otherNode = nodeMap.get(otherNodeId);
      if (otherNode && otherNode.entityType === 'relationship') {
        relationshipNodeIds.push(otherNodeId);
      }
    }

    for (const relationshipNodeId of relationshipNodeIds) {
      for (const relationshipEdge of ((entityGraph && entityGraph.edges) || [])) {
        if (relationshipEdge.from !== relationshipNodeId && relationshipEdge.to !== relationshipNodeId) {
          continue;
        }
        const counterpartId = relationshipEdge.from === relationshipNodeId ? relationshipEdge.to : relationshipEdge.from;
        if (!counterpartId || counterpartId === nodeId) {
          continue;
        }
        const counterpartNode = nodeMap.get(counterpartId);
        if (!counterpartNode || counterpartNode.entityType !== 'character') {
          continue;
        }
        addNeighbor({
          id: counterpartNode.entityId,
          name: normalizeEntityLabel(counterpartNode.name || counterpartNode.entityId, counterpartNode.entityId),
          type: counterpartNode.entityType,
          entityPageHref: getPrimaryEntityHref(counterpartNode.entityType, counterpartNode.entityId, counterpartNode.href)
        });
      }
    }
  }

  const primaryContinuation = (isPlaceLikeEntity && placeNeighborCandidates.length > 0
    ? placeNeighborCandidates[0]
    : null)
    || connectedCandidates.find((candidate) => candidate.type === 'book')
    || connectedCandidates.find((candidate) => candidate.type === 'character')
    || connectedCandidates.find((candidate) => candidate.type === 'environment' || candidate.type === 'landmark')
    || continueExploring[0] || null;

  const continuationHeading = isPlaceLikeEntity
    ? (placeNeighborCandidates.length > 0 ? 'Neighbors you might meet here' : 'Follow this place into the next part of the story')
    : 'Where would you like to wander next?';
  const continuationIntro = isPlaceLikeEntity
    ? (placeNeighborCandidates.length > 0
      ? 'These are neighbors who often bring this place to life.'
      : (primaryContinuation
        ? `This place feels most alive when you follow ${primaryContinuation.name}.`
        : 'This place opens naturally into the next story, person, or memory around Hawkins Hollow.'))
    : `People who explored ${entityLabel} also wandered through:`;
  const primaryContinuationButton = primaryContinuation && primaryContinuation.entityPageHref
    ? `<p><a class="button" href="../../${primaryContinuation.entityPageHref}">Continue with ${primaryContinuation.name}</a></p>`
    : '';

  const placeContinuationList = entity.type === 'relationship'
    ? continueExploring.filter((candidate) => candidate.type === 'book' && candidate.entityPageHref).slice(0, 8)
    : placeNeighborCandidates.length > 0
      ? placeNeighborCandidates.slice(0, 8)
      : continueExploring;

  const continueHtml = placeContinuationList.length === 0
    ? '<p>More connected entities are still being mapped. For now, choose another nearby path from the map or search.</p>'
    : `<ul>${placeContinuationList.map((candidate) => {
      const href = candidate.entityPageHref || candidate.href || '';
      if (!href) {
        return `<li>${candidate.name || candidate.title || candidate.id}</li>`;
      }
      return `<li><a href="../../${href}">${candidate.name || candidate.title || candidate.id}</a></li>`;
    }).join('')}</ul>`;

  if (isPlaceLikeEntity) {
    const placeBanner = (banners && (banners.places || banners.map)) || {
      title: 'Meet the Places of Hawkins Hollow',
      subtitle: 'Every path in Hawkins Hollow leads to a place worth knowing.',
      bannerId: '021',
      image: 'assets/banners/021 Hawkins Hollow Places Ribbon.png',
      alt: 'Places ribbon welcoming visitors into the neighborhoods, paths, and gathering spots of Hawkins Hollow.'
    };
    const placeName = entityLabel;
    const otherPlaceType = entity.type === 'landmark' ? 'environment' : 'landmark';
    const sameNamedOtherPlaceType = getEntitiesForType(entityIndex, otherPlaceType)
      .some((candidate) => String(candidate.name || candidate.title || '').trim().toLowerCase() === placeName.toLowerCase());
    const placeMetaDescription = sameNamedOtherPlaceType
      ? `${placeName} is one of Hawkins Hollow's ${entity.type === 'landmark' ? 'landmarks' : 'places'}, with connected neighbors and stories to follow.`
      : `Spend a little time in ${placeName} and keep wandering through Hawkins Hollow one welcoming step at a time.`;
    const placeAssociationKey = `${String(entity.type || '').toLowerCase()}:${String(entity.id || '').toUpperCase()}`;
    const freebieAssociationSection = renderFreebieAssociationSections(
      (freebiePageAssociations && freebiePageAssociations.byPlaceKey.get(placeAssociationKey)) || [],
      {
        hrefPrefix: '../../',
        idPrefix: `place-${entity.type}-${entity.id}-freebies`
      }
    );
    const placeArtwork = getPlaceArtworkPathByName(placeName, entity.type === 'landmark' ? 'Landmark' : 'Place');
    const rawPlaceStoryText = String(storyText || '');
    const storyFunctionMatch = rawPlaceStoryText.match(/Story Function:\s*([\s\S]*)/i);
    const placeStorySource = storyFunctionMatch && storyFunctionMatch[1]
      ? storyFunctionMatch[1]
      : rawPlaceStoryText.replace(/^.*?Environment Identity:\s*/i, '');
    const placeStoryLine = toWarmExcerpt(
      placeStorySource,
      `${placeName} is one of those welcoming corners where neighbors naturally slow down and spend a little more time together.`,
      240
    );

    const allNeighborCandidates = placeNeighborCandidates.length > 0
      ? placeNeighborCandidates
      : connectedCandidates.filter((candidate) => candidate.type === 'character');
    const previewNeighbors = allNeighborCandidates.slice(0, 4);
    const hasMoreNeighborsThanPreview = allNeighborCandidates.length > previewNeighbors.length;

    const storyCandidates = connectedCandidates.filter((candidate) => candidate.type === 'book');
    const previewStories = storyCandidates.slice(0, 3);

    const nearbyCandidates = connectedCandidates.filter(
      (candidate) => (candidate.type === 'environment' || candidate.type === 'landmark') && candidate.id !== entity.id
    );
    const nearbyFallback = getEntitiesForType(entityIndex, entity.type)
      .filter((candidate) => String(candidate.id || '') !== String(entity.id || ''))
      .slice(0, 8)
      .map((candidate) => ({
        id: candidate.id,
        name: normalizeEntityLabel(candidate.name || candidate.title || candidate.id, candidate.id),
        type: candidate.type,
        entityPageHref: candidate.entityPageHref || candidate.href || ''
      }));
    const allNearbyPlaces = nearbyCandidates.length > 0 ? nearbyCandidates : nearbyFallback;
    const previewNearby = allNearbyPlaces.slice(0, 4);
    const hasMoreNearbyThanPreview = allNearbyPlaces.length > previewNearby.length;
    const additionalNearbyPlaces = hasMoreNearbyThanPreview
      ? allNearbyPlaces.slice(previewNearby.length)
      : [];

    const neighborCards = previewNeighbors.length === 0
      ? '<p>More regular neighbors will appear here as this place keeps welcoming visitors.</p>'
      : `<div class="character-neighbor-list">${previewNeighbors.map((candidate) => {
        const name = normalizeEntityLabel(candidate.name || 'Neighbor', candidate.id);
        const note = candidate.description || '';
        const portrait = candidate.heroImage
          ? `<img class="place-neighbor-portrait" src="../../${escapeHtml(candidate.heroImage.replace(/^\//, ''))}" alt="${imageAlt('portrait', name, candidate.heroImage)}" width="96" height="96" loading="lazy" />`
          : '';
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        return `<article class="character-neighbor-card">
          ${portrait}
          <h3>${href ? `<a href="${href}">${name}</a>` : name}</h3>
          ${note ? `<p>${escapeHtml(note)}</p>` : ''}
        </article>`;
      }).join('')}</div>`;

    const storyCards = previewStories.length === 0
      ? '<p>Stories that pass through this place will appear here as the neighborhood grows.</p>'
      : `<div class="character-story-list">${previewStories.map((candidate) => {
        const storyTitle = normalizeEntityLabel(candidate.name || 'A Hawkins Hollow story', candidate.id);
        const storyNote = toWarmExcerpt(
          candidate.excerpt || candidate.description,
          `${storyTitle} passes through ${placeName} in a way that helps the neighborhood feel connected.`,
          160
        );
        const coverPath = String(candidate.coverImage || '').replace(/^\//, '');
        const media = coverPath
          ? `<img src="../../${coverPath}" alt="${imageAlt('cover', storyTitle)}" loading="lazy" width="110" height="150" />`
          : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        return `<article class="character-story-card">
          <div class="character-story-media">${media}</div>
          <div class="character-story-copy">
            <h3>${storyTitle}</h3>
            <p>${storyNote}</p>
            ${href ? `<p><a class="character-story-link" href="${href}">About this story and resources &rarr;</a></p>` : ''}
          </div>
        </article>`;
      }).join('')}</div>`;

    const nearbyCards = previewNearby.length === 0
      ? '<p>More nearby places will appear here as paths are mapped.</p>'
      : `<div class="character-story-list">${previewNearby.map((candidate) => {
        const nearbyName = normalizeEntityLabel(candidate.name || 'Another nearby place', candidate.id);
        const kind = candidate.type === 'landmark' ? 'Landmark' : 'Place';
        const nearbyImage = getPlaceArtworkPathByName(nearbyName, kind).replace(/^\//, '');
        const media = nearbyImage
          ? `<img src="../../${nearbyImage}" alt="${imageAlt('place', nearbyName, nearbyImage)}" loading="lazy" width="110" height="150" />`
          : '<div class="character-story-thumb-placeholder place-thumb" aria-hidden="true"></div>';
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        return `<article class="character-story-card">
          <div class="character-story-media">${media}</div>
          <div class="character-story-copy">
            <p class="character-neighbor-tag">${kind}</p>
            <h3>${href ? `<a href="${href}">${nearbyName}</a>` : nearbyName}</h3>
            <p>${nearbyName} is a natural next stop if you'd like to keep wandering from ${placeName}.</p>
          </div>
        </article>`;
      }).join('')}</div>`;

    const timeMatch = String(storyText || '').match(/\b(morning|afternoon|evening|sunset|dusk|night)\b/i);
    const seasonMatch = String(storyText || '').match(/\b(spring|summer|autumn|fall|winter)\b/i);
    const specialList = [
      `Why neighbors come: ${placeStoryLine}`,
      `What usually happens: ${allNeighborCandidates.length > 0 ? 'Conversation, listening, and small moments shared between familiar neighbors.' : 'Gentle pauses, observation, and room for stories to begin.'}`,
      `Time of day that feels nicest: ${timeMatch ? timeMatch[1] : 'The quieter parts of the day when families can slow down.'}`,
      `Seasonal feeling: ${seasonMatch ? seasonMatch[1] : 'Small seasonal shifts that keep this place familiar while still feeling alive.'}`,
      'Small traditions: Returning here to listen, read, and welcome someone else into the next part of the walk.'
    ];

    const fullNeighborList = allNeighborCandidates.length > 0
      ? `<ul>${allNeighborCandidates.map((candidate) => {
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        const label = normalizeEntityLabel(candidate.name || candidate.id, candidate.id);
        return `<li>${href ? `<a href="${href}">${label}</a>` : label}</li>`;
      }).join('')}</ul>`
      : '<p>More regular neighbors are still being mapped.</p>';

    const fullNearbyList = additionalNearbyPlaces.length > 0
      ? `<ul>${additionalNearbyPlaces.map((candidate) => {
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        const label = normalizeEntityLabel(candidate.name || candidate.id, candidate.id);
        return `<li>${href ? `<a href="${href}">${label}</a>` : label}</li>`;
      }).join('')}</ul>`
      : '<p>More nearby places are still being mapped.</p>';

    const placeHero = placeArtwork
      ? `<img class="character-hero-full" src="../../${placeArtwork.replace(/^\//, '')}" alt="${imageAlt('place', placeName, placeArtwork)}" width="640" height="640" />`
      : '';

    return renderLayout(
      placeName,
      placeMetaDescription,
      `<section class="content-card" aria-labelledby="place-arrival">
        <p class="eyebrow">Meet the Places</p>
        ${placeHero}
        <h1 id="place-arrival">Spend a little time in ${placeName}</h1>
        <p>${placeStoryLine}</p>
        <p><strong>This visit should feel:</strong> Familiar, welcoming, and connected to the same neighborhood walk.</p>
        <p>
          <a class="button" href="../../map.html">Return to the map</a>
          <a class="button" href="../../start-here.html#where-shall-we-go">Where Shall We Go Today?</a>
        </p>
      </section>

      <section class="content-card" aria-labelledby="place-neighbors">
        <h2 id="place-neighbors">Meet the neighbors you'll often find here</h2>
        ${neighborCards}
        ${hasMoreNeighborsThanPreview ? `<p class="section-continue"><a class="button" href="#place-all-neighbors">Find everyone who spends time at ${placeName} &rarr;</a></p>` : ''}
      </section>

      <section class="content-card" aria-labelledby="place-stories">
        <h2 id="place-stories">Stories that begin or pass through here</h2>
        ${storyCards}
      </section>

      ${freebieAssociationSection}

      <section class="content-card" aria-labelledby="place-nearby">
        <h2 id="place-nearby">Nearby places to wander next</h2>
        ${nearbyCards}
        ${hasMoreNearbyThanPreview ? '<p class="section-continue"><a class="button" href="#place-all-nearby">Explore more places nearby &rarr;</a></p>' : ''}
      </section>

      <section class="content-card" aria-labelledby="place-special">
        <h2 id="place-special">What makes this place special?</h2>
        <ul>${specialList.map((item) => `<li>${item}</li>`).join('')}</ul>
      </section>

      ${hasMoreNeighborsThanPreview ? `<section id="place-all-neighbors" class="content-card" aria-labelledby="place-all-neighbors-heading">
        <h2 id="place-all-neighbors-heading">Everyone who spends time at ${placeName}</h2>
        ${fullNeighborList}
      </section>` : ''}

      ${hasMoreNearbyThanPreview ? `<section id="place-all-nearby" class="content-card" aria-labelledby="place-all-nearby-heading">
        <h2 id="place-all-nearby-heading">More places nearby</h2>
        ${fullNearbyList}
      </section>` : ''}

      `,
      site,
      nav,
      `${site.domain}/${entity.entityPageHref || entity.href || ''}`,
      config,
      placeBanner,
      '../../',
      entityEligibility.robots,
      {},
      'body'
    );
  }

  if (entity.type === 'relationship') {
    const portrait = getRelationshipPortraitPath(entity);
    const relationshipBanner = portrait ? {image:portrait, bannerId:'relationship-portrait', alt:'Relationship portrait of ' + entityLabel} : null;
    const relationshipParticipants = connectedCandidates.filter((candidate) => candidate.type === 'character');
    const relationshipPlaces = connectedCandidates.filter(
      (candidate) => candidate.type === 'environment' || candidate.type === 'landmark'
    );
    const fallbackRelationshipPlaces = continueExploring.filter(
      (candidate) => candidate.type === 'environment' || candidate.type === 'landmark'
    );

    const primaryPerson = relationshipParticipants[0] || null;
    const secondaryPerson = relationshipParticipants[1] || null;
    const relationshipStorySourceMatch = String(storyText || '').match(/Relationship Function:\s*([\s\S]*)/i);
    const relationshipStorySource = relationshipStorySourceMatch && relationshipStorySourceMatch[1]
      ? relationshipStorySourceMatch[1]
      : String(storyText || '').replace(/^.*?Relationship Function:\s*/i, '');
    const relationshipStoryLine = toWarmExcerpt(
      relationshipStorySource,
      primaryPerson && secondaryPerson
        ? `${primaryPerson.name} and ${secondaryPerson.name} show how neighbors make room for each other in small, steady ways.`
        : `${entityLabel} is one of the shared connections that helps Hawkins Hollow feel welcoming and real.`,
      240
    );

    const participantCards = relationshipParticipants.length === 0
      ? '<p>Named neighbors for this connection will appear here as mapping expands.</p>'
      : `<div class="start-here-grid">${relationshipParticipants.slice(0, 6).map((candidate) => {
        const name = normalizeEntityLabel(candidate.name || 'Neighbor', candidate.id);
        const firstName = name.split(' ')[0];
        const character = getEntityByTypeAndId(entityIndex, 'character', candidate.id) || {};
        const thumbnail = getCharacterThumbnailPath(character);
        const portrait = thumbnail ? `<img class="relationship-neighbor-portrait" src="../../${escapeHtml(thumbnail)}" alt="${imageAlt('portrait', name, thumbnail)}" width="144" height="144" loading="lazy" />` : '';
        const note = toWarmExcerpt(
          candidate.excerpt || candidate.description,
          `${firstName} helps this connection stay warm, clear, and easy to step into.`,
          150
        );
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        return `<article class="start-here-item">
          ${portrait}
          <p class="eyebrow">Neighbor in this connection</p>
          <h3>${href ? `<a href="${href}">${name}</a>` : name}</h3>
          <p>${note}</p>
        </article>`;
      }).join('')}</div>`;

    const placeCandidates = relationshipPlaces.length > 0
      ? relationshipPlaces
      : fallbackRelationshipPlaces;
    const placeList = placeCandidates.length === 0
      ? '<p>Connected places are still being mapped for this relationship.</p>'
      : `<ul>${placeCandidates.slice(0, 8).map((candidate) => {
        const label = normalizeEntityLabel(candidate.name || candidate.id, candidate.id);
        const typeLabel = candidate.type === 'landmark' ? 'Landmark' : 'Place';
        const href = candidate.entityPageHref ? `../../${candidate.entityPageHref}` : '';
        return `<li>${href ? `<a href="${href}">${label}</a>` : label} (${typeLabel})</li>`;
      }).join('')}</ul>`;

    const nextStory = connectedCandidates.find((candidate) => candidate.type === 'book' && candidate.entityPageHref);
    const relationshipPrimaryButton = nextStory
      ? `<p><a class="button" href="../../${nextStory.entityPageHref}">About ${nextStory.name}</a></p>`
      : '<p><a class="button" href="../../map.html">Open the map</a></p>';

    return renderLayout(
      entityLabel,
      `Meet the shared connection in ${entityLabel} and choose a gentle next step through Hawkins Hollow.`,
      `<section class="content-card" aria-labelledby="relationship-arrival">
        <p class="eyebrow">Shared connection</p>
        <h1 id="relationship-arrival">Spend a moment with ${entityLabel}</h1>
        <p>${relationshipStoryLine}</p>
        <p><strong>Who this is for:</strong> Families and readers who want to understand how neighbors support one another in everyday moments.</p>
        <p><strong>Why this matters:</strong> This connection helps the wider story world feel steady, relational, and welcoming.</p>
        <p>
          <a class="button" href="../../characters.html">Meet the neighbors</a>
          <a class="button" href="../../map.html">Open the map</a>
          <a class="button" href="../../storybook-shelf.html">Browse books</a>
        </p>
      </section>

      <section class="content-card" aria-labelledby="relationship-neighbors">
        <h2 id="relationship-neighbors">Who you'll meet in this connection</h2>
        ${participantCards}
      </section>

      <section class="content-card" aria-labelledby="relationship-places">
        <h2 id="relationship-places">Where this connection often appears</h2>
        <p>Follow one nearby place to watch this relationship in context.</p>
        ${placeList}
      </section>

      <section class="content-card" aria-labelledby="relationship-next-step">
        <h2 id="relationship-next-step">Choose your next step</h2>
        <p>${continuationIntro}</p>
        ${relationshipPrimaryButton}
        <p>Or choose another path:</p>
        ${continueHtml}
      </section>

      `,
      site,
      nav,
      `${site.domain}/${entity.entityPageHref || entity.href || ''}`,
      config,
      relationshipBanner,
      '../../',
      entityEligibility.robots,
      {},
      'body'
    );
  }

  return renderLayout(
    entityLabel,
    entityDescription,
    `<section class="content-card">
      <h1>${entityLabel}</h1>
      ${identityRows.join('')}
    </section>

    <section class="content-card">
      <h2>Story</h2>
      <p>${storyText || 'Canonical story details will appear here as ingestion expands.'}</p>
    </section>

    <section class="content-card">
      <h2>Connections</h2>
      ${connectionsHtml}
    </section>

    <section class="content-card">
      <h2>Resources</h2>
      ${resourceLinks.join(' ')}
    </section>

    <section class="content-card">
      <h2>${continuationHeading}</h2>
      <p>${continuationIntro}</p>
      ${primaryContinuationButton}
      <p>${isPlaceLikeEntity ? (placeNeighborCandidates.length > 0 ? 'Or meet another neighbor from this place:' : 'Or choose another nearby path:') : 'Nearby paths:'}</p>
      ${continueHtml}
    </section>

    `,
    site,
    nav,
    `${site.domain}/${entity.entityPageHref || entity.href || ''}`,
    config,
    null,
    '../../',
    entityEligibility.robots,
    {},
    'body'
  );
}

function renderSearchSection() {
  return `<section class="content-card" aria-labelledby="library-search">
      <h2 id="library-search">Search Hawkins Hollow</h2>
      <p>Search across books, songs, nursery rhymes, characters, places, relationships, and activities from one shared memory.</p>
      <label for="library-search-input"><strong>Search by title, name, ID, series, ASIN, or keywords</strong></label>
      <input id="library-search-input" class="search-input" type="search" placeholder="Try: Lillian, puddle, HH-S-0025" />
      <p class="search-hint">We found a few different paths to explore around Hawkins Hollow.</p>
      <div id="library-search-results" class="search-results" aria-live="polite"></div>
    </section>

    <script>
      (function () {
        const input = document.getElementById('library-search-input');
        const resultsEl = document.getElementById('library-search-results');
        if (!input || !resultsEl) {
          return;
        }

        function escapeHtml(value) {
          return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        }

        function renderMessage(message) {
          resultsEl.innerHTML = '<p>' + escapeHtml(message) + '</p>';
        }

        function getTypeLabel(type) {
          const labels = {
            book: '📚 Books',
            character: '👧 Characters',
            song: '🎵 Kids Songs',
            rhyme: '🎶 Nursery Rhymes',
            environment: '🌳 Places',
            landmark: '📍 Landmarks',
            relationship: '❤️ Relationships',
            activity: '🎁 Activities',
            resource: '🧰 Resources'
          };
          return labels[type] || ('🔎 ' + (type || 'Other'));
        }

        function groupRecordsByType(records) {
          return records.reduce(function (groups, item) {
            const record = item && item.record ? item.record : item;
            const key = (record.type || 'other').toLowerCase();
            if (!groups[key]) {
              groups[key] = [];
            }
            groups[key].push(item);
            return groups;
          }, {});
        }

        function getTypeSortRank(type) {
          const order = {
            book: 1,
            character: 2,
            song: 3,
            rhyme: 4,
            environment: 5,
            landmark: 6,
            relationship: 7,
            activity: 8,
            resource: 9,
            other: 10
          };
          return order[type] || 99;
        }

        function toSearchableText(record) {
          return [
            record.type,
            record.id,
            record.title,
            record.series,
            record.asin,
            (record.keywords || []).join(' ')
          ]
            .join(' ')
            .normalize('NFKD')
            .replace(/[\\u0300-\\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim()
            .replace(/\\s+/g, ' ');
        }

        function getFreebieStructuredQueryKinds(query, vocabulary) {
          const normalizedQuery = toSearchableText({ title: query });
          const participantNames = (vocabulary.participants || []).map(function (person) {
            return toSearchableText({ title: person.name });
          });
          const firstNameCounts = {};
          participantNames.forEach(function (name) {
            const firstName = name.split(' ')[0];
            firstNameCounts[firstName] = (firstNameCounts[firstName] || 0) + 1;
          });
          const kinds = new Set();
          if (participantNames.indexOf(normalizedQuery) !== -1
            || (!normalizedQuery.includes(' ') && firstNameCounts[normalizedQuery] === 1)) {
            kinds.add('participants');
          }
          const locationNames = (vocabulary.places || []).map(function (place) { return toSearchableText({ title: place.name }); })
            .concat((vocabulary.literalLocations || []).map(function (name) { return toSearchableText({ title: name }); }));
          if (locationNames.some(function (name) { return name === normalizedQuery || name.indexOf(normalizedQuery + ' ') === 0; })) {
            kinds.add('locations');
          }
          return { normalizedQuery: normalizedQuery, kinds: kinds };
        }

        function matchesStructuredFreebieQuery(record, normalizedQuery, kinds) {
          const participantMatch = kinds.has('participants') && (record.participants || []).some(function (person) {
            const name = toSearchableText({ title: person.name });
            return name === normalizedQuery || (!normalizedQuery.includes(' ') && name.split(' ')[0] === normalizedQuery);
          });
          const locations = (record.literalLocations || []).concat((record.canonicalLocations || []).map(function (place) { return place.name; }));
          const locationMatch = kinds.has('locations') && locations.some(function (name) {
            const normalizedName = toSearchableText({ title: name });
            return normalizedName === normalizedQuery || normalizedName.indexOf(normalizedQuery + ' ') === 0;
          });
          return participantMatch || locationMatch;
        }

        function parseCatalogIdQuery(query) {
          const compact = String(query || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
          const match = /^HH([A-Z+]+)(\\d{1,4})$/.exec(compact);
          return match
            ? 'HH-' + match[1] + '-' + match[2].padStart(4, '0')
            : '';
        }

        function summarizeRecord(record, graphByNodeId, graphEdgesByNodeId) {
          const type = (record.type || '').toLowerCase();
          const nodeId = type && record.id ? (type + ':' + record.id) : '';
          const nodeEdges = nodeId && graphEdgesByNodeId[nodeId] ? graphEdgesByNodeId[nodeId] : [];
          const node = nodeId && graphByNodeId[nodeId] ? graphByNodeId[nodeId] : null;

          if (type === 'song' || type === 'rhyme') {
            return {
              kind: type === 'song' ? 'Kids Song' : 'Nursery Rhyme',
              summary: record.summary || 'A Hawkins Hollow song to explore.'
            };
          }

          if (type === 'book') {
            return {
              kind: 'Book',
              summary: nodeEdges.length > 0
                ? ('Connected to ' + nodeEdges.length + ' entity relationship(s).')
                : 'Cataloged in Hawkins Hollow library index.'
            };
          }

          if (type === 'character') {
            const friendNames = nodeEdges
              .map(function (edge) {
                const otherId = edge.from === nodeId ? edge.to : edge.from;
                const other = graphByNodeId[otherId];
                return other && other.entityType === 'character' ? other.name : '';
              })
              .filter(Boolean)
              .slice(0, 3);
            const friendLine = friendNames.length > 0
              ? ('Friends and neighbors: ' + friendNames.join(', ') + (friendNames.length >= 3 ? '...' : '') + '.')
              : 'Character connections are growing as canon extraction expands.';
            return {
              kind: 'Character',
              summary: friendLine
            };
          }

          if (type === 'environment' || type === 'landmark') {
            const visitorNames = nodeEdges
              .filter(function (edge) { return edge.relationshipType === 'mentions-character'; })
              .map(function (edge) {
                const otherId = edge.from === nodeId ? edge.to : edge.from;
                const other = graphByNodeId[otherId];
                return other && other.entityType === 'character' ? other.name : '';
              })
              .filter(Boolean)
              .slice(0, 4);
            const visitorLine = visitorNames.length > 0
              ? ('Visited by ' + visitorNames.join(', ') + (visitorNames.length >= 4 ? '...' : '') + '.')
              : 'Place references are ready for more story links.';
            return {
              kind: type === 'environment' ? 'Place' : 'Landmark',
              summary: visitorLine
            };
          }

          if (type === 'relationship') {
            return {
              kind: 'Relationship',
              summary: nodeEdges.length > 0
                ? ('Maps to ' + nodeEdges.length + ' graph connection(s).')
                : 'Relationship indexed and ready for deeper linking.'
            };
          }

          if (type === 'activity') {
            return {
              kind: 'Activity',
              summary: 'Activity entries will grow as companion package extraction expands.'
            };
          }

          return {
            kind: type ? (type.charAt(0).toUpperCase() + type.slice(1)) : 'Entity',
            summary: node
              ? ('Connected to ' + nodeEdges.length + ' graph relationship(s).')
              : 'Indexed in Hawkins Hollow memory.'
          };
        }

        function renderResults(records, query) {
          if (!query) {
            renderMessage('Start typing to search the library index.');
            return;
          }

          if (records.length === 0) {
            renderMessage('No matches found for "' + query + '".');
            return;
          }

          const limitedRecords = records.slice(0, 60);
          const grouped = groupRecordsByType(limitedRecords);
          const groupKeys = Object.keys(grouped).sort(function (a, b) {
            const rankDiff = getTypeSortRank(a) - getTypeSortRank(b);
            if (rankDiff !== 0) {
              return rankDiff;
            }
            return a.localeCompare(b);
          });

          const groupsHtml = groupKeys.map(function (type) {
            const items = grouped[type].map(function (item) {
              const record = item.record || item;
              const details = item.details || { kind: record.type || 'Entity', summary: '' };
              if (record.type === 'song' || record.type === 'rhyme') {
                const media = record.imageUrl
                  ? '<img src="' + escapeHtml(record.imageUrl) + '" alt="Title illustration for ' + escapeHtml(record.title) + '" loading="lazy" width="110" height="150" />'
                  : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
                const listenLabel = record.type === 'song' ? 'Listen to this song' : 'Watch this nursery rhyme';
                const mediaLink = record.youtubeUrl
                  ? '<p><a class="button" href="' + escapeHtml(record.youtubeUrl) + '" target="_blank" rel="noopener noreferrer">' + listenLabel + '</a></p>'
                  : '';
                return '<article class="character-story-card">'
                  + '<div class="character-story-media">' + media + '</div>'
                  + '<div class="character-story-copy">'
                  + '<h3><a href="' + escapeHtml(record.href || '#') + '">' + escapeHtml(record.title || record.id || 'Untitled') + '</a></h3>'
                  + '<p class="search-result-kind">' + escapeHtml(details.kind) + '</p>'
                  + '<p class="story-metadata-line">' + escapeHtml(record.id || '') + '</p>'
                  + (record.summary ? '<p>' + escapeHtml(record.summary) + '</p>' : '')
                  + mediaLink
                  + '</div></article>';
              }
              const meta = [record.id, record.series].filter(Boolean).join(' | ');
              const href = record.href || '#';
              return '<article class="search-result-item">'
                + '<h4><a href="' + escapeHtml(href) + '">' + escapeHtml(record.title || record.id || 'Untitled') + '</a></h4>'
                + '<p class="search-result-kind">' + escapeHtml(details.kind || 'Entity') + '</p>'
                + (meta ? '<p>' + escapeHtml(meta) + '</p>' : '')
                + (record.asin ? '<p>ASIN: ' + escapeHtml(record.asin) + '</p>' : '')
                + (details.summary ? '<p class="search-result-summary">' + escapeHtml(details.summary) + '</p>' : '')
                + '</article>';
            }).join('');

            return '<section class="search-group">'
              + '<h3>' + escapeHtml(getTypeLabel(type)) + ' (' + grouped[type].length + ')</h3>'
              + items
              + '</section>';
          }).join('');

          resultsEl.innerHTML = '<p><strong>' + records.length + '</strong> result(s)</p>' + groupsHtml;
        }

        Promise.all([
          fetch('generated/search-index.json').then(function (response) { return response.json(); }),
          fetch('generated/entity-graph.json').then(function (response) { return response.json(); }).catch(function () { return { nodes: [], edges: [] }; })
        ])
          .then(function (payloads) {
            const payload = payloads[0] || { records: [] };
            const graph = payloads[1] || { nodes: [], edges: [] };
            const records = Array.isArray(payload.records) ? payload.records : [];
            const freebieVocabulary = payload.freebieSearch && payload.freebieSearch.vocabulary
              ? payload.freebieSearch.vocabulary
              : { participants: [], places: [], literalLocations: [] };
            const graphByNodeId = (graph.nodes || []).reduce(function (map, node) {
              map[node.id] = node;
              return map;
            }, {});
            const graphEdgesByNodeId = (graph.edges || []).reduce(function (map, edge) {
              if (!map[edge.from]) {
                map[edge.from] = [];
              }
              if (!map[edge.to]) {
                map[edge.to] = [];
              }
              map[edge.from].push(edge);
              map[edge.to].push(edge);
              return map;
            }, {});
            renderMessage('Start typing to search the library index.');
            input.addEventListener('input', function () {
              const query = input.value.trim();
              const normalizedQuery = toSearchableText({ title: query });
              const terms = normalizedQuery.split(' ').filter(Boolean);
              const catalogIdQuery = parseCatalogIdQuery(query);
              const structuredQuery = getFreebieStructuredQueryKinds(query, freebieVocabulary);
              const exactIdMatches = catalogIdQuery
                ? records.filter(function (record) { return String(record.id || '').toUpperCase() === catalogIdQuery; })
                : [];
              if (exactIdMatches.length > 0) {
                renderResults(exactIdMatches.map(function (record) {
                  return { record: record, details: summarizeRecord(record, graphByNodeId, graphEdgesByNodeId) };
                }), query);
                return;
              }
              const filtered = records.filter(function (record) {
                if (record.type === 'song' || record.type === 'rhyme') {
                  if (structuredQuery.kinds.size > 0) {
                    return matchesStructuredFreebieQuery(record, structuredQuery.normalizedQuery, structuredQuery.kinds);
                  }
                  const freebieText = toSearchableText({
                    type: record.type,
                    id: record.id,
                    title: record.title,
                    series: record.series,
                    asin: record.asin,
                    keywords: record.keywords
                  });
                  return terms.every(function (term) { return freebieText.indexOf(term) !== -1; });
                }
                const searchable = toSearchableText(record);
                return terms.every(function (term) {
                  return searchable.indexOf(term) !== -1;
                });
              });
              renderResults(filtered.map(function (record) {
                const details = summarizeRecord(record, graphByNodeId, graphEdgesByNodeId);
                return {
                  record: record,
                  details: details
                };
              }), input.value.trim());
            });
          })
          .catch(function () {
            renderMessage('Search index could not be loaded.');
          });
      })();
    </script>`;
}

function renderStartHereDiscoverySections(discoveryIndex) {
  return renderDiscoveryHub(discoveryIndex);
}

function buildAmazonLookup(amazonIndex) {
  const byId = new Map();
  const byTitle = new Map();
  for (const record of (amazonIndex && amazonIndex.records) || []) {
    if (record && record.id) {
      byId.set(record.id.toUpperCase(), record);
    }
    const titleKey = normalizeAmazonMatchKey(record && record.title);
    if (titleKey && !byTitle.has(titleKey)) {
      byTitle.set(titleKey, record);
    }
  }
  return { byId, byTitle };
}

function normalizeAmazonMatchKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getAmazonRecordForBook(book, amazonLookup) {
  if (!amazonLookup) {
    return null;
  }

  const id = getCanonicalBookId(book).toUpperCase();
  if (id) {
    const record = amazonLookup.byId?.get(id);
    return String(record?.status || '').toLowerCase() === 'live' ? record : null;
  }

  const titleKey = normalizeAmazonMatchKey(book && (book.title || book.name));
  if (titleKey && amazonLookup.byTitle && amazonLookup.byTitle.has(titleKey)) {
    const record = amazonLookup.byTitle.get(titleKey);
    return String(record?.status || '').toLowerCase() === 'live' ? record : null;
  }

  return null;
}

function getSeriesBooksFromLibraryIndex(libraryIndex, seriesName) {
  return ((libraryIndex && libraryIndex.books) || [])
    .filter((book) => (book.series || '').toLowerCase() === seriesName.toLowerCase())
    .sort((a, b) => a.id.localeCompare(b.id));
}

function renderSeriesDoorwayFromLibraryIndex(libraryIndex, seriesName, audienceText, experienceText, reassuranceText, invitationLabel, canonicalBookRouteRegistry) {
  const books = getSeriesBooksFromLibraryIndex(libraryIndex, seriesName)
    .filter((book) => Boolean(getCanonicalBookRoute(book, canonicalBookRouteRegistry)));
  const starter = books[0] || null;
  const starterLine = starter
    ? `<p><strong>Start with:</strong> <a href="${getCanonicalBookRoute(starter, canonicalBookRouteRegistry)}">${getBookPublicTitle(starter) || getCanonicalBookId(starter)}</a></p>`
    : '<p><strong>Start with:</strong> <a href="#library-search">Use search to find a story in this collection.</a></p>';
  const invitationTitle = invitationLabel || "When you're finished";
  const reassuranceLine = reassuranceText
    ? `<p><strong>${invitationTitle}:</strong> ${reassuranceText}</p>`
    : '';

  return `<p><strong>Who it is for:</strong> ${audienceText}</p>
    <p><strong>Experience:</strong> ${experienceText}</p>
    ${starterLine}
    ${reassuranceLine}`;
}

function renderSeriesCardsFromLibraryIndex(libraryIndex, seriesName, amazonLookup, canonicalBookRouteRegistry) {
  const books = getSeriesBooksFromLibraryIndex(libraryIndex, seriesName)
    .filter((book) => Boolean(getCanonicalBookRoute(book, canonicalBookRouteRegistry)));

  if (books.length === 0) {
    return '<p class="status-label">No books discovered yet in this series.</p>';
  }

  return `<div class="card-grid">${books
    .map((book) => {
      const pdf = (book.files || []).find((file) => file.toLowerCase().endsWith('.pdf'));
      const fileCount = (book.files || []).length;
      const detailHref = getCanonicalBookRoute(book, canonicalBookRouteRegistry);
      const amazon = getAmazonRecordForBook(book, amazonLookup);
      const links = amazon && amazon.links ? amazon.links : {};
      const buttons = [
        links.paperback ? `<a class="button" href="${links.paperback}" target="_blank" rel="noopener noreferrer">Buy Paperback</a>` : '',
        links.hardcover ? `<a class="button" href="${links.hardcover}" target="_blank" rel="noopener noreferrer">Buy Hardcover</a>` : '',
        links.kindle ? `<a class="button" href="${links.kindle}" target="_blank" rel="noopener noreferrer">Buy Kindle</a>` : ''
      ]
        .filter((value) => Boolean(value))
        .join(' ');
      const amazonLine = buttons || (amazon && amazon.url
        ? `<a href="${amazon.url}" target="_blank" rel="noopener noreferrer">View on Amazon</a>`
        : 'Retail purchase links are not available in this release.');
      const canonicalId = getCanonicalBookId(book);
        const publicTitle = getBookPublicTitle(book) || canonicalId;
      return `<article class="book-card">
          <h3>${publicTitle}</h3>
          <p><strong>Canonical ID:</strong> ${canonicalId}</p>
          <p><strong>Public Title:</strong> ${publicTitle}</p>
          <p><strong>Series:</strong> ${book.series || 'Unknown'}</p>
          <p><strong>Files Indexed:</strong> ${fileCount}</p>
          <p>${pdf ? 'PDF discovered in Library' : 'Reader PDF is not listed in the current Library index.'}</p>
          <p>${amazonLine}</p>
          <a class="button" href="${detailHref}">Open Book Details</a>
        </article>`;
    })
    .join('')}</div>`;
}

function renderIndexedBookDetailPage(book, site, nav, config, amazonLookup, experienceContext = {}) {
  const detailPath = experienceContext.detailHref || getBookPageHref(book);
  const canonicalId = getCanonicalBookId(book);
  const normalizedBookForCopy = {
    ...book,
    slug: String(book && book.slug ? book.slug : canonicalId).toLowerCase(),
    title: getBookPublicTitle(book) || canonicalId,
    seriesSlug: resolveSeriesSlug(book)
  };
  const amazon = getAmazonRecordForBook(book, amazonLookup);
  const bookAvailability = book.publicAvailability;
  const bookModelByCanonicalId = experienceContext.bookModelByCanonicalId || new Map();
  const characterByCanonicalId = experienceContext.characterByCanonicalId || new Map();
  const environmentByCanonicalId = experienceContext.environmentByCanonicalId || new Map();
  const companionResourceRegistry = experienceContext.companionResourceRegistry || null;
  const presentationModel = experienceContext.presentationModel || {};
  const storyCharacters = Array.isArray(experienceContext.storyCharacters) ? experienceContext.storyCharacters : [];
  const storyCharactersPageHref = experienceContext.storyCharactersPageHref || '';
  const experienceBook = bookModelByCanonicalId.get(canonicalId.toUpperCase()) || null;
  const bannerBook = experienceBook || bookModelByCanonicalId.get(canonicalId.toUpperCase()) || book;
  const routeOwnedSocialBanner = String(getCanonicalBookId(bannerBook) || '').toUpperCase() === canonicalId.toUpperCase()
    && normalizeMetadataTitle(getBookPublicTitle(bannerBook)) === normalizeMetadataTitle(getBookPublicTitle(book))
    ? getBookCoverBanner(bannerBook)
    : null;
  const isbnValues = [...new Set((bookAvailability?.printEditions || []).flatMap(e=>[e.identifiers?.isbn13,e.identifiers?.isbn10,e.identifiers?.isbn]).filter(Boolean))];
  const offers = [];
  if (bookAvailability?.print && amazon && amazon.links) {
    if (amazon.links.paperback) {
      offers.push({
        '@type': 'Offer',
        url: amazon.links.paperback,
        availability: mapStatusToAvailability(amazon.status),
        itemCondition: 'https://schema.org/NewCondition',
        category: 'Paperback',
        price: (amazon.price || '').replace(/[^0-9.]/g, '') || undefined,
        priceCurrency: amazon.price ? 'USD' : undefined
      });
    }
    if (amazon.links.hardcover) {
      offers.push({
        '@type': 'Offer',
        url: amazon.links.hardcover,
        availability: mapStatusToAvailability(amazon.status),
        itemCondition: 'https://schema.org/NewCondition',
        category: 'Hardcover'
      });
    }
    if (amazon.links.kindle) {
      offers.push({
        '@type': 'Offer',
        url: amazon.links.kindle,
        availability: mapStatusToAvailability(amazon.status),
        category: 'EBook'
      });
    }
  }

  const jsonLdObject = {
    '@context': 'https://schema.org',
    '@type': 'Book',
    name: getBookPublicTitle(book) || getCanonicalBookId(book),
    identifier: getCanonicalBookId(book),
    url: `${site.domain}/${detailPath}`,
    inLanguage: 'en',
    author: { '@type': 'Person', name: 'Grandpa Siebert (aka Uncle David)' },
    workExample: bookAvailability?.printEditions.map(edition => ({ '@type':'Book', identifier:edition.editionId, bookFormat:edition.format, isbn:edition.identifiers?.isbn13 || edition.identifiers?.isbn10 || edition.identifiers?.isbn || undefined, offers:(edition.links || []).filter(verifiedLink).map(link=>({'@type':'Offer',url:link.url})) })),
    bookEdition: amazon && amazon.edition ? amazon.edition : undefined,
    isbn: isbnValues.length > 0 ? isbnValues : undefined,
    isPartOf: book.series
      ? {
          '@type': 'CreativeWorkSeries',
          name: book.series
        }
      : undefined,
    offers: offers.length > 0 ? offers : undefined
  };
  const jsonLd = JSON.stringify(jsonLdObject, null, 2);

  const experienceCharacters = Array.isArray(experienceBook && experienceBook.characters)
    ? experienceBook.characters
    : [];
  const experienceEnvironments = Array.isArray(experienceBook && experienceBook.environments)
    ? experienceBook.environments
    : [];
  const resolvedCharacter = experienceCharacters
    .map((characterId) => characterByCanonicalId.get(String(characterId || '').toUpperCase()))
    .find((character) => Boolean(character)) || null;
  const resolvedEnvironment = experienceEnvironments
    .map((environmentId) => environmentByCanonicalId.get(String(environmentId || '').toUpperCase()))
    .find((environment) => Boolean(environment)) || null;
  const rawSynopsisText = String((experienceBook && (experienceBook.summary || experienceBook.description)) || '').trim();
  const rawInvitationText = String((experienceBook && experienceBook.description) || '').trim();
  const synopsisText = isGenericStoryPlaceholder(rawSynopsisText) ? '' : rawSynopsisText;
  const invitationText = isGenericStoryPlaceholder(rawInvitationText) ? '' : rawInvitationText;
  const characterList = storyCharacters
    .map((character) => `<li><a href="../characters/${character.slug}.html">${character.name}</a></li>`)
    .join('');
  const storyCharacterSection = storyCharacters.length > 0
    ? `<p><strong>Characters you will meet in this story:</strong></p><ul>${characterList}</ul>`
    : '';
  const environmentList = experienceEnvironments
    .map((environmentId) => {
      const environment = environmentByCanonicalId.get(String(environmentId || '').toUpperCase());
      if (!environment) {
        return '';
      }
      return `<li><a href="../${getEntityPageHref('environment', environment.id, environment.name)}">${environment.name}</a></li>`;
    })
    .filter((value) => Boolean(value))
    .join('');

  const isSpencerExperiencePass = canonicalId.toUpperCase() === 'HH-B-0001';
  const experienceIntroCard = isSpencerExperiencePass
    ? `<section class="content-card" aria-labelledby="story-introduction">
      <h2 id="story-introduction">Welcome. Let us introduce you to Spencer.</h2>
      ${invitationText ? `<p><em>${invitationText}</em></p>` : ''}
      ${synopsisText ? `<p>${synopsisText}</p>` : ''}
      ${storyCharacterSection || '<p><strong>Characters you will meet in this story:</strong></p><ul><li>Spencer Field Mouse</li><li>Alice Mole</li></ul>'}
      <p><strong>You'll visit</strong></p>
      <ul>${environmentList || '<li>Story Stump</li><li>Pond Edge</li><li>Farmhouse Porch</li>'}</ul>
      <p><strong>Perfect for</strong></p>
      <p>Beginning readers who enjoy gentle adventures, kind friendships, and stories that celebrate curiosity.</p>
      <p><strong>Where to go next</strong></p>
      <p>Keep following the Storybooks path by meeting Spencer again, visiting a familiar place, or choosing another story.</p>
      <p>
        <a class="button" href="../storybook-shelf.html">Return to the Storybook Shelf</a>
        <a class="button" href="../characters/spencer-field-mouse.html">Meet Spencer</a>
        <a class="button" href="../${getEntityPageHref('environment', 'ENV-0028', 'Story Stump')}">Explore the Story Stump</a>
        <a class="button" href="../books.html">Browse more stories</a>
      </p>
    </section>`
    : '';

  const isStorybookLike = String(book && book.series || '').toLowerCase().includes('storybook') || String((book && book.seriesCode) || '').toUpperCase() === 'A';
  const continuationHeading = resolvedCharacter
    ? `Meet ${resolvedCharacter.name}`
    : resolvedEnvironment
      ? `Visit ${resolvedEnvironment.name}`
      : (isStorybookLike ? 'Continue the story' : 'Continue exploring');
  const continuationMessage = resolvedCharacter
    ? `This is the next place to turn when you want to know more about the curious heart of this story.`
    : resolvedEnvironment
      ? `This place helps the story feel more real, and it often opens the door to the next chapter of the adventure.`
      : 'This next step keeps the story feeling alive after the final page.';
  const seriesSlug = resolveSeriesSlug(normalizedBookForCopy);
  const seriesPageHref = seriesSlug ? `../${getSeriesPageHref(seriesSlug)}` : '../books.html';
  const seriesReturnLabel = seriesSlug === 'storybooks'
    ? 'Return to the Storybook Shelf'
    : `Return to ${book.series || 'this series'}`;
  const continuationPrimaryLink = `<a class="button" href="${seriesPageHref}">${seriesReturnLabel}</a>`;
  const continuationSecondaryLinks = `<a class="button" href="../map.html">Explore more of Hawkins Hollow</a>`;
  const continuationCard = `<section class="content-card" aria-labelledby="story-continue">
      <h2 id="story-continue">${continuationHeading}</h2>
      <p>${continuationMessage}</p>
      <p>${continuationPrimaryLink}</p>
      <p>${continuationSecondaryLinks ? `<strong>Also:</strong> ${continuationSecondaryLinks}</p>` : ''}
    </section>`;

  const generatedInvitation = getBookSpecificInvitation(normalizedBookForCopy, { mode: 'detail' });
  const pageDescription = isSpencerExperiencePass
    ? (invitationText || generatedInvitation)
    : (invitationText || generatedInvitation);

  // Lead precedence: Story Master Website Description, then Book Model description, then generated invitation.
  const storyIntroLead = (presentationModel.storyMasterWebsiteDescription && presentationModel.storyMasterWebsiteDescription.value
    || invitationText || generatedInvitation).trim();
  const normalizeDescriptionText = (value) => String(value || '')
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const leadKey = normalizeDescriptionText(storyIntroLead);
  // Body precedence: SM Long, SM Short, Book Model summary, Book Model description, generated body.
  // Skip any candidate identical to the selected lead so visitors never see the same sentence twice.
  const bodyCandidates = [
    presentationModel.storyMasterLongDescription,
    presentationModel.storyMasterShortDescription,
    presentationModel.bookModelSummary,
    invitationText,
    synopsisText
  ].filter((candidate) => Boolean(candidate) && normalizeDescriptionText(candidate) !== leadKey);
  const storyIntroBody = bodyCandidates.length > 0 ? bodyCandidates[0] : getBookDetailBody(normalizedBookForCopy);
  const storyGuidanceBlock = presentationModel.themes
    ? `<section class="story-guidance" aria-label="This story gently explores"><p class="story-guidance-heading">This story gently explores</p><div class="story-guidance-group"><h3>Themes you'll find here</h3><p>${presentationModel.themes.values.map((theme) => `<a href="../themes.html?theme=${encodeURIComponent(String(theme).trim().toLowerCase())}">${escapeHtml(theme)}</a>`).join(' &bull; ')}</p></div></section>`
    : renderStoryGuidanceBlock(experienceBook || {});
  const readingAgeBlock = presentationModel.readingAge ? `<p class="story-metadata-line"><strong>Reading Age:</strong> ${escapeHtml(presentationModel.readingAge.value)}</p>` : '';
  const resourcePreview = presentationModel.resources && presentationModel.resources.preview.length > 0
    ? `<section class="content-card" aria-labelledby="story-resource-preview"><h2 id="story-resource-preview">Companion Resources</h2><div class="start-here-grid">${presentationModel.resources.preview.map((resource) => {
      const href = getCompanionResourcePublishedUrl(resource);
      return `<article class="start-here-item"><p class="eyebrow">${escapeHtml(getCompanionResourceAudience(resource))}</p><h3>${escapeHtml(resource.publicName || resource.resourceId)}</h3><p>${escapeHtml(resource.summary || '')}</p><p><strong>Type:</strong> ${escapeHtml((resource.structural && resource.structural.resourceType) || resource.resourceType || 'Resource')}</p>${href ? `<p><a class="button" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Open resource</a></p>` : ''}</article>`;
    }).join('')}</div></section>` : '';
  const isSpencerBook = String(getBookPublicTitle(book) || canonicalId).toLowerCase().includes('spencer');
  const primaryStoryCharacter = storyCharacters[0] || null;
  const primaryStoryCharacterFirstName = primaryStoryCharacter
    ? String(primaryStoryCharacter.name || '').split(' ')[0]
    : '';
  const storyActionLabel = primaryStoryCharacter
    ? (storyCharacters.length > 1
      ? `Meet this story's characters`
      : (primaryStoryCharacterFirstName ? `Meet ${primaryStoryCharacterFirstName}` : 'Meet this story\'s character'))
    : isSpencerBook
      ? 'Meet Spencer'
      : 'Meet the characters';
  const storyActionHref = storyCharactersPageHref;
  const amazonReadHref = (amazon && amazon.links && (amazon.links.paperback || amazon.links.hardcover || amazon.links.kindle))
    || (amazon && amazon.url)
    || seriesPageHref;
  const amazonReadAttrs = String(amazonReadHref).startsWith('http')
    ? ' target="_blank" rel="noopener noreferrer"'
    : '';
  const amazonReadLabel = String(amazonReadHref).startsWith('http')
    ? 'View on Amazon'
    : 'Explore this series';
  const storyIntroCard = `<section class="content-card" aria-labelledby="story-intro-heading">
      <p class="eyebrow">${escapeHtml(book.series || 'Hawkins Hollow')} · Story ${Number(canonicalId.slice(-4))}</p>
      <h2 id="story-intro-heading">${getBookPublicTitle(book) || canonicalId}</h2>
      <p class="story-intro-lead"><em>${storyIntroLead}</em></p>
      <p>${storyIntroBody}</p>
      ${storyCharacterSection}
      ${readingAgeBlock}
      ${storyGuidanceBlock}
      <p>
        ${bookAvailability ? '' : `<a class="button" href="${amazonReadHref}"${amazonReadAttrs}>${amazonReadLabel}</a>`}
        ${storyActionHref ? `<a class="button" href="${storyActionHref}">${storyActionLabel}</a>` : ''}
      </p>
    </section>`;
  const companionResourceSection = experienceBook?.publicResources?.length ? '' : renderBookCompanionResourcesSection(experienceBook || book, companionResourceRegistry);

  return renderLayout(
    `${getBookPublicTitle(book) || canonicalId}`,
    pageDescription,
    `${experienceIntroCard}${storyIntroCard}${bookAvailability ? renderAvailability(bookAvailability) : ''}${renderCatalogMetadata(experienceBook, presentationModel)}${resourcePreview}${companionResourceSection}${renderKeepExploring(experienceContext.discoveryIndex, experienceContext.detailHref, "../")}${continuationCard}
    <script type="application/ld+json">${jsonLd}</script>`,
    site,
    nav,
    `${site.domain}/${detailPath}`,
    config,
    getBookCoverBanner(bannerBook),
    '../',
    '',
    { socialImageBanner: routeOwnedSocialBanner }
  );
}

function catalogResourceLabel(value) {
  return String(value || '').replace(/\.(?:pdf|mp3|png|jpe?g)$/i,'').replace(/^HH-[A-Z+]+-\d{4}[-— ]*/,'').replace(/^(?:(?:ACT|ACCESS|EDU|FAM|READ|PRIMARY|ALTERNATE|DISCUSS|COLOR|NOTES|GUIDE|SUPPORT|SEQ|VOCAB|MATCH|OBJECT|PACE|RECOG|SCAV|BP3)-)+/,'').replace(/-V\d+-.*$/i,'').replace(/[_-]+/g,' ').trim();
}
function renderCatalogMetadata(book, presentation) {
  if (!book) return '';
  const metadata = book.sourceMetadata || {};
  const lines = [
    ['Author', metadata.author || 'Grandpa Siebert (aka Uncle David)'],
    ['Story number', String(Number(getCanonicalBookId(book).slice(-4)))],
    ['Recommended age', metadata.ageRange], ['Reading / grade level',metadata.gradeRange],
    ['Reading skills',metadata.readingSkills], ['Accessibility',metadata.accessibility]
  ].filter(([,value]) => value);
  const cast = (metadata.characterInformation || []).map(v=>`<li>${escapeHtml(v)}</li>`).join('');
  const resources = book.publicResources || [];
  const songs = resources.filter(r=>r.contentType === 'audio/mpeg');
  const downloads = resources.filter(r=>r.contentType !== 'audio/mpeg');
  return `<section class="content-card" aria-label="About this book"><h2>About this book</h2><dl>${lines.map(([key,value])=>`<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>${cast ? `<h3>Characters in this story</h3><ul>${cast}</ul>` : ''}${book.sourceMetadata ? '<h3>Accessibility and reading support</h3><p>The library edition provides read-along narration and labeled page controls. Read and listen at your own pace. Free reading-support downloads are listed below where available.</p>' : ''}</section>`
    + (resources.length ? `<section class="content-card" aria-label="Free songs and companion resources"><h2>Free songs and companion resources</h2><p>These songs and activities remain free. No membership or registration is required.</p>${songs.map(r=>`<div class="book-theme"><h3>${escapeHtml(catalogResourceLabel(r.title))}</h3><audio controls preload="none" aria-label="${escapeHtml(catalogResourceLabel(r.title))}"><source src="${escapeHtml(r.url)}" type="audio/mpeg" /></audio><p><a href="${escapeHtml(r.url)}">Download theme song</a></p></div>`).join('')}${downloads.length ? `<ul>${downloads.map(r=>`<li><a href="${escapeHtml(r.url)}">${escapeHtml(catalogResourceLabel(r.title))}</a> (${r.contentType === "application/pdf" ? "PDF" : "Image"})</li>`).join('')}</ul>` : ''}</section>` : '');
}

function renderMembershipInvitation() {
  return `<section class="membership-invitation content-card" aria-labelledby="membership-invitation-heading">
      <p class="eyebrow">Optional narrated-library membership</p>
      <h2 id="membership-invitation-heading">Become Part of Hawkins Hollow</h2>
      <p>Alongside our physical children's books, our growing collection of narrated digital stories offers another way to enjoy Hawkins Hollow. Read along, listen together and share meaningful stories with the children in your life.</p>
      <p><strong>Celebrate our opening with an inaugural annual membership starting at just $30.</strong> Sponsored-family memberships are also available, with special introductory rates.</p>
      <div class="membership-invitation-actions">
        <a class="button" href="https://read.hawkinshollowbooks.com/pricing">Explore Membership Options</a>
        <a href="https://read.hawkinshollowbooks.com/sign-in">Already a Member? Sign In</a>
      </div>
      <p>Individual membership is $4 a month or $36 a year at standard pricing. Each adult has their own account. Children listening alongside an adult need no additional membership.</p>
      <p>Create and verify your free adult account to view your available membership offer. Inaugural pricing is available for purchases completed before <time datetime="2026-12-26T00:01:00-06:00">December 26, 2026, at 12:01 a.m. Central Standard Time</time>. Your inaugural renewal rate remains locked while your membership continues.</p>
      <details class="membership-price-details"><summary>Compare all individual and sponsored-family annual packages</summary>
        <div class="membership-price-scroll" tabindex="0" role="region" aria-label="Standard and inaugural annual membership prices">
          <table><caption>Annual prices in U.S. dollars for purchased adult seats</caption><thead><tr><th scope="col">Adults</th><th scope="col">Standard / year</th><th scope="col">Inaugural / year</th></tr></thead>
          <tbody>${[[36,30],[69,57],[99,82],[126,104],[150,124],[171,142],[190,158],[207,172],[222,184],[235,195]].map(([standard,inaugural],i)=>`<tr><th scope="row">${i+1}</th><td>${standard}</td><td>${inaugural}</td></tr>`).join('')}</tbody></table>
        </div>
        <p>Full successful first-year payment earns the original exact per-adult annual rate while the sponsorship remains continuously active, including after the offer ends. You pay for all purchased adult seats, including seats saved for later. Review the current terms and selected price before paying.</p>
      </details>
      <p><a href="https://read.hawkinshollowbooks.com/pricing">Compare individual and sponsored-family prices</a> · <a href="https://read.hawkinshollowbooks.com/register">Create an adult account</a></p>
      <p class="membership-free-assurance"><strong>And everything we've always offered for free remains free.</strong> Membership is optional. Our companion activities, free songs and nursery rhymes remain permanently free. The Free Story of the Week and seasonal free collection are available without membership or registration.</p>
    </section>`;
}

function renderLayout(title, description, content, site, nav, canonicalUrl, config, banner, pathPrefix = '', robots = '', metadata = {}, headingOwner = 'banner') {
  if (!['banner', 'body'].includes(headingOwner)) {
    throw new Error(`Unknown primary heading owner: ${headingOwner}`);
  }
  const themePage = new URL(canonicalUrl).pathname.replace(/^\//, '');
  const freeLibraryNotice = themePage === ''
    ? `<section class="free-library-announcement" aria-label="Free reading library">
      <h2>A Season of Stories</h2>
      <p>Enjoy our free holiday stories and Free Story of the Week. Read along, listen together and discover activities for the whole family.</p>
      <a class="free-library-link" href="https://read.hawkinshollowbooks.com/library">Explore Our Free Story Library</a>
      <p class="free-library-assurance">No membership or registration required.</p>
    </section>`
    : '';
  const themeSection = themePage === 'community.html' ? renderCommunityTheme() : renderThemeSection(themePage, { previewBase: process.env.HH_THEME_SONG_PREVIEW_BASE || '' });
  const bannerTitleTag = headingOwner === 'body' ? 'span' : 'h1';
  const metadataTitle = metadata.title || title;
  const pageTitle = `${metadataTitle} | ${site.siteName}`;
  const normalizedDescription = normalizeMetaDescription(description, `${metadataTitle} in ${site.siteName}.`);
  const metaDescription = normalizedDescription.length < 50
    ? normalizeMetaDescription(`${metadataTitle} in ${site.siteName}. ${normalizedDescription}`, `${metadataTitle} in ${site.siteName}.`)
    : normalizedDescription;
  const isIndexable = !/(?:^|,)\s*noindex\b/i.test(String(robots || ''));
  const socialBanner = Object.prototype.hasOwnProperty.call(metadata, 'socialImageBanner')
    ? metadata.socialImageBanner
    : banner;
  const socialImage = isIndexable ? getVerifiedSocialImageUrl(socialBanner, site.domain, root) : '';
  const socialMetadata = isIndexable
    ? `<meta property="og:title" content="${escapeHtml(pageTitle)}" />
    <meta property="og:description" content="${escapeHtml(metaDescription)}" />
    <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="${escapeHtml(site.siteName)}" />
    ${socialImage ? `<meta property="og:image" content="${escapeHtml(socialImage)}" />` : ''}
    <meta name="twitter:card" content="${socialImage ? 'summary_large_image' : 'summary'}" />
    <meta name="twitter:title" content="${escapeHtml(pageTitle)}" />
    <meta name="twitter:description" content="${escapeHtml(metaDescription)}" />
    <meta name="twitter:url" content="${escapeHtml(canonicalUrl)}" />
    ${socialImage ? `<meta name="twitter:image" content="${escapeHtml(socialImage)}" />` : ''}`
    : '';
  const devBanner = config.previewMode
    ? `<section class="dev-banner"><strong>${config.previewMessage}</strong><br />${config.previewSubmessage}</section>`
    : '';
  const bannerTitle = banner ? banner.title || title : title;
  const bannerSubtitle = banner ? banner.subtitle || '' : '';
  const bannerAlt = banner && banner.alt === '' ? '' : getImageAlt('banner', banner && banner.alt || bannerTitle, banner && banner.image);
  const bannerIdAttr = banner && banner.bannerId ? ` data-banner-id="${banner.bannerId}"` : '';
  const bannerSectionIdAttr = banner && (banner.imageIsExternal || banner.bannerId === 'relationship-portrait') ? bannerIdAttr : '';
  const bannerImageSrc = banner && banner.image
    ? (banner.imageIsExternal ? banner.image : `${pathPrefix}${banner.image}`)
    : '';
  const bannerImage = banner && banner.image
    ? `<img class="page-banner-image" src="${bannerImageSrc}" alt="${escapeHtml(bannerAlt)}"${bannerIdAttr} />`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(pageTitle)}</title>
    <meta name="description" content="${escapeHtml(metaDescription)}" />
    ${robots ? `<meta name="robots" content="${robots}" />` : ''}
    <link rel="canonical" href="${canonicalUrl}" />
    ${socialMetadata}
    <link rel="stylesheet" href="${pathPrefix}styles.css" />
  </head>
  <body>
    ${devBanner}
    <header class="site-header">
      <div class="brand">${site.siteName}</div>
      <nav class="site-nav" aria-label="Primary navigation">
        ${nav.items.map((item) => `<a href="${pathPrefix}${item.href}">${item.label}</a>`).join('')}
        <a href="https://read.hawkinshollowbooks.com/library">Read &amp; Listen Free</a>
        <a href="https://read.hawkinshollowbooks.com/pricing">Memberships</a>
        <a href="https://read.hawkinshollowbooks.com/sign-in">Member Sign In</a>
      </nav>
    </header>${freeLibraryNotice ? `\n    ${freeLibraryNotice}` : ''}

    <main class="page-shell">
      ${bannerTitle ? `<section class="page-banner"${bannerSectionIdAttr}>${bannerImage}<div class="page-banner-copy"><${bannerTitleTag}>${bannerTitle}</${bannerTitleTag}>${bannerSubtitle ? `<p>${bannerSubtitle}</p>` : ''}</div></section>` : ''}
      ${themeSection}${content}
    </main>

    <footer class="site-footer">
      <p>${site.footerText}</p>
    </footer>
  </body>
</html>`;
}

function renderLandingPage(page, site, nav, config, banner, seriesData) {
  const illustrations = new Map(readJson('data/homepage-illustrations.json').illustrations.map(artwork => [artwork.key, artwork]));
  const illustrate = (key, representativeBook = false) => {
    const artwork = illustrations.get(key);
    if (!artwork) return '';
    const image = `<img src="${escapeHtml(artwork.image)}" alt="${representativeBook ? escapeHtml(artwork.alt) : ''}" width="360" height="360" loading="lazy" decoding="async" />`;
    return representativeBook
      ? `<figure class="home-series-preview">${image}<figcaption>${escapeHtml(artwork.caption)}</figcaption></figure>`
      : `<div class="home-discovery-illustration" aria-hidden="true">${image}</div>`;
  };
  const homepageSeries = ((seriesData && seriesData.series) || [])
    .slice()
    .sort((a, b) => (a.sortOrder || Number.MAX_SAFE_INTEGER) - (b.sortOrder || Number.MAX_SAFE_INTEGER));

  return renderLayout(
    page.title,
    site.tagline,
    `<section class="content-card" aria-labelledby="act-one">
      <p class="eyebrow">Act One</p>
      <h2 id="act-one">Welcome Home</h2>
      <section class="hero-card">
        <p class="eyebrow">Welcome to</p>
        <h1>${site.siteName}</h1>
        <p class="welcome-home-line">Look who's home!</p>
        <p>Hawkins Hollow is a warm, connected story world where children grow through friendship, family, reading, feelings, discovery, and meaningful participation in everyday life.</p>
        <a class="button discovery-home-entry" href="start-here.html#where-shall-we-go">Where Shall We Go Today? &rarr;</a>
        <a class="button" href="books.html">Browse the Complete Bookshelf</a>
      </section>

      <section class="content-card seasonal-note" id="seasonal-note" aria-live="polite">
        <h3 id="seasonal-title">Welcome Home This Season</h3>
        <p id="seasonal-copy">The porch light is on, and Hawkins Hollow is ready for your next visit.</p>
      </section>

      <section class="content-card seasonal-feature" id="seasonal-feature" aria-labelledby="seasonal-feature-title">
        <h3 id="seasonal-feature-title">Grandpa's Thought for Today</h3>
        <div id="seasonal-feature-body"></div>
      </section>
    </section>

    <section class="content-card" aria-labelledby="act-two">
      <p class="eyebrow">Act Two</p>
      <h2 id="act-two">Where would you like to begin today?</h2>
      <p>Choose any path. You do not have to start in one place to belong here.</p>
      <div class="start-anywhere-grid home-discovery-grid">
        <a class="start-anywhere-item" href="books.html" aria-label="Explore Books">
          ${illustrate('discover-books')}
          <h3>Explore Books</h3>
          <p>Browse stories, reading paths, and shared-reading collections.</p>
        </a>

        <a class="start-anywhere-item" href="characters.html" aria-label="Meet a Character">
          ${illustrate('discover-character')}
          <h3>Meet a Character</h3>
          <p>Meet the friends and families who make Hawkins Hollow feel like home.</p>
        </a>

        <a class="start-anywhere-item" href="map.html" aria-label="Visit a Place">
          ${illustrate('discover-place')}
          <h3>Visit a Place</h3>
          <p>Explore familiar places and see where a walk through Hawkins Hollow might lead.</p>
        </a>

        <a class="start-anywhere-item" href="books.html" aria-label="Explore a Friendship">
          ${illustrate('discover-friendship')}
          <h3>Explore a Friendship</h3>
          <p>Follow relationships through connected stories and journeys.</p>
        </a>

        <a class="start-anywhere-item" href="resources.html" aria-label="Find a Family Activity">
          ${illustrate('discover-activity')}
          <h3>Find a Family Activity</h3>
          <p>Find a shared activity, then continue into a related story.</p>
        </a>

        <a class="start-anywhere-item" href="community.html" aria-label="Celebrate a Season">
          ${illustrate('discover-season')}
          <h3>Celebrate a Season</h3>
          <p>Discover seasonal story poems, gatherings, and neighborhood traditions.</p>
        </a>
      </div>
    </section>

    <section class="content-card" aria-labelledby="series-spotlight">
      <p class="eyebrow">Choose a shelf</p>
      <h2 id="series-spotlight">Choose the kind of experience you want today</h2>
      <p>Each series is a different way into the same Hawkins Hollow world. Choose the kind of story, reading moment, or everyday discovery that fits today.</p>
      <div class="start-here-grid home-series-grid">
        ${homepageSeries.map((series) => {
          const presentation = getSeriesPresentationAuthority(series);
          const editorial = getSeriesEditorial(series);
          return `<article class="start-here-item">
          ${illustrate('series-' + series.slug, true)}
          <h3>${series.title}</h3>
          <p>${presentation.lead}</p>
          <p><a class="button" href="${getSeriesPageHref(series.slug)}">${editorial.invitationLabel}</a></p>
        </article>`;
        }).join('')}
      </div>
      <p><a href="books.html">See every series</a></p>
    </section>

    <section class="content-card" aria-labelledby="freebie-doorway">
      <p class="eyebrow">Sing and say together</p>
      <h2 id="freebie-doorway">Songs and rhymes from Hawkins Hollow</h2>
      <p>Bring Hawkins Hollow into the room, the car, the classroom, or a quiet moment together with songs and nursery rhymes made for joining in.</p>
      <div class="start-anywhere-grid">
        <a class="start-anywhere-item" href="kids-songs.html" aria-label="Kids Songs">
          ${illustrate('resource-songs')}
          <h3>Kids Songs</h3>
          <p>Singable Hawkins Hollow songs with words to follow, easy ways to join in, and recordings when available.</p>
        </a>

        <a class="start-anywhere-item" href="nursery-rhymes.html" aria-label="Nursery Rhymes">
          ${illustrate('resource-rhymes')}
          <h3>Nursery Rhymes</h3>
          <p>Short Hawkins Hollow rhymes made to read, say, tap, and share together, with recordings when available.</p>
        </a>
      </div>
    </section>

    <section class="content-card" aria-labelledby="act-three">
      <p class="eyebrow">Featured Paths</p>
      <h2 id="act-three">If this is your first visit</h2>
      <p>Try one of these gentle pathways and see where your curiosity leads.</p>
      <p>Each path connects a person, a place, and a story so new visitors can understand how the world fits together.</p>
      <p id="todays-wander-copy"><strong>Something Grandpa noticed today:</strong> <span id="todays-wander-kind">Notice</span> - The orchard feels especially peaceful today.</p>
      <p id="todays-wander-invitation">If you feel like a short walk, the path starts there.</p>
      <p><a id="todays-wander-link" class="button" href="map.html">Take This Walk</a></p>
      <div class="start-here-grid">
        <article class="start-here-item">
          <h3>Meet Spencer</h3>
          <p><strong>Path:</strong> Meet Spencer -> Visit Old Oak -> Read Spencer's Sound Trail</p>
          <p><a class="button" href="characters/spencer-field-mouse.html">Begin with Spencer</a></p>
        </article>

        <article class="start-here-item">
          <h3>Looking for Bedtime?</h3>
          <p><strong>Path:</strong> Visit Bedtime Library -> Meet Grandma -> Read Together</p>
          <p><a class="button" href="bedtime-library.html">Begin with Bedtime Library</a></p>
        </article>

        <article class="start-here-item">
          <h3>Family Activity Path</h3>
          <p><strong>Path:</strong> Open Resources -> Pick an activity -> Continue with a related story</p>
          <p><a class="button" href="resources.html">Begin with Resources</a></p>
        </article>
      </div>
    </section>

    ${renderMembershipInvitation()}

    <section class="content-card" aria-labelledby="act-four">
      <p class="eyebrow">Act Four</p>
      <h2 id="act-four">When you are ready to take a story home</h2>
      <p>Books matter in Hawkins Hollow, but they come after welcome, belonging, and discovery.</p>
      <p>If today's walk introduced a story your family loves, you can bring that title home and keep the conversation going tonight.</p>
      <p>The invitation is simple: explore first, connect deeply, and then choose the books that fit your family best.</p>
      <p>
        <a class="button" href="books.html">Browse Books</a>
        <a class="button" href="storybook-shelf.html">Open the Storybook Shelf</a>
      </p>
    </section>

    ${renderSearchSection()}

    <script>
      (function () {
        var titleEl = document.getElementById('seasonal-title');
        var copyEl = document.getElementById('seasonal-copy');
        var featureBodyEl = document.getElementById('seasonal-feature-body');
        if (!titleEl || !copyEl) {
          return;
        }

        var params = new URLSearchParams(window.location.search || '');
        var override = String(params.get('season') || '').toLowerCase();
        var month = new Date().getMonth() + 1;

        function getWeekNumber(date) {
          var d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
          var dayNum = d.getUTCDay() || 7;
          d.setUTCDate(d.getUTCDate() + 4 - dayNum);
          var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
          return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
        }

        function pickSeason() {
          if (override === 'spring' || override === 'summer' || override === 'autumn' || override === 'winter') {
            return override;
          }
          if (month >= 3 && month <= 5) {
            return 'spring';
          }
          if (month >= 6 && month <= 8) {
            return 'summer';
          }
          if (month >= 9 && month <= 11) {
            return 'autumn';
          }
          return 'winter';
        }

        var season = pickSeason();
        var seasonCopy = {
          spring: {
            thoughts: [
              {
                title: 'From the porch this morning',
                copy: 'I noticed a few new flowers along the orchard path this morning. They seem to know spring has finally arrived.'
              },
              {
                title: 'A little note from Grandpa',
                copy: 'The creek has been running a little livelier this week. Feels like the whole Hollow is stretching awake.'
              },
              {
                title: 'From the gate today',
                copy: 'There is a new brightness on the garden rows lately. Makes a person want to take the long way home.'
              },
              {
                title: 'A quiet thought for today',
                copy: 'The mornings have been softer these past few days. Good weather for wandering and wondering.'
              }
            ],
            featureTitle: 'Visit a Place',
            featureHref: 'map.html',
            featureCopy: 'The paths are opening for the season. Start with a place and let the world grow from there.'
          },
          summer: {
            thoughts: [
              {
                title: 'From the porch this morning',
                copy: 'The shade under Old Oak has been mighty comfortable lately. It is a fine place to read together.'
              },
              {
                title: 'A little note from Grandpa',
                copy: 'The paths have been full of long shadows at supper time. Feels like everyone is in no hurry at all.'
              },
              {
                title: 'From the gate today',
                copy: 'I passed the garden fence and heard laughter clear across the lane. That is a good sound to keep around.'
              },
              {
                title: 'A quiet thought for today',
                copy: 'The evenings have been staying with us a little longer. Plenty of time for one more chapter.'
              }
            ],
            featureTitle: 'Explore Books',
            featureHref: 'books.html',
            featureCopy: 'Summer is a good time to slow down, settle in, and read together. A shared story can turn a long evening into a favorite family memory.'
          },
          autumn: {
            thoughts: [
              {
                title: 'From the porch this morning',
                copy: 'The leaves have started telling stories of their own. Sometimes the quiet walks are the best ones.'
              },
              {
                title: 'A little note from Grandpa',
                copy: 'The leaves have been taking their time this year. I rather like that.'
              },
              {
                title: 'From the gate today',
                copy: 'There is a crispness in the air that makes the long path feel friendlier somehow.'
              },
              {
                title: 'A quiet thought for today',
                copy: 'Some days call for a basket, a sweater, and a story read out loud before supper.'
              }
            ],
            featureTitle: 'Explore a Friendship',
            featureHref: 'books.html',
            featureCopy: 'This is a good season for listening closely and following the threads between friends. Stories about relationships feel especially meaningful when the days turn quieter.'
          },
          winter: {
            thoughts: [
              {
                title: 'From the porch this morning',
                copy: 'The kettle is warm, the porch light is on, and there always seems to be room for one more story.'
              },
              {
                title: 'A little note from Grandpa',
                copy: 'The porch has been a little quieter lately. Seems like good weather for one more story.'
              },
              {
                title: 'From the gate today',
                copy: 'There is a stillness over the lane this week that makes every kind word travel farther.'
              },
              {
                title: 'A quiet thought for today',
                copy: 'Cold evenings have a way of gathering folks close. Perfect time to read shoulder to shoulder.'
              }
            ],
            featureTitle: 'Find a Family Activity',
            featureHref: 'resources.html',
            featureCopy: 'Quiet days are perfect for shared activities, family time, and cozy discovery. A small activity and a gentle story can make home feel even warmer.'
          }
        };

        var selected = seasonCopy[season] || seasonCopy.winter;
        var thoughtList = selected.thoughts || [];
        var week = getWeekNumber(new Date());
        var thought = thoughtList.length > 0 ? thoughtList[week % thoughtList.length] : {
          title: 'From the porch today',
          copy: 'The porch light is on, and Hawkins Hollow is ready for your next visit.'
        };

        titleEl.textContent = thought.title;
        copyEl.textContent = thought.copy;
        document.body.classList.add('season-' + season);

        if (featureBodyEl) {
          featureBodyEl.innerHTML = '<p><strong><a href="' + selected.featureHref + '">' + selected.featureTitle + '</a></strong></p>'
            + '<p>' + selected.featureCopy + '</p>';
        }

        var wanderCopyEl = document.getElementById('todays-wander-copy');
        var wanderInvitationEl = document.getElementById('todays-wander-invitation');
        var wanderLinkEl = document.getElementById('todays-wander-link');
        var wanders = [
          {
            mode: 'Notice',
            observation: 'The orchard is especially peaceful this morning.',
            invitation: 'If you feel like a short walk, start there.',
            href: 'map.html',
            cta: 'Take This Walk'
          },
          {
            mode: 'Share',
            observation: 'Spencer has been waiting for another visitor.',
            invitation: 'If you are with someone today, say hello together and see where one friendship leads.',
            href: 'characters/spencer-field-mouse.html',
            cta: 'Visit Spencer'
          },
          {
            mode: 'Remember',
            observation: 'This always reminds me that quiet stories can settle a whole evening.',
            invitation: 'If tonight feels a little full, the Bedtime Library is a gentle place to land.',
            href: 'bedtime-library.html',
            cta: 'Begin Quietly'
          },
          {
            mode: 'Wonder',
            observation: 'The old bridge has been on my mind this morning.',
            invitation: 'I keep wondering how it sounds after a gentle rain. If you pass that way, listen for it.',
            href: 'map.html',
            cta: 'Start At The Bridge'
          }
        ];

        if (wanderCopyEl && wanderLinkEl && wanders.length > 0) {
          var wander = wanders[week % wanders.length];
          wanderCopyEl.innerHTML = '<strong>Something Grandpa noticed today:</strong> '
            + '<span id="todays-wander-kind">' + (wander.mode || 'Notice') + '</span> - '
            + wander.observation;
          if (wanderInvitationEl) {
            wanderInvitationEl.textContent = wander.invitation || '';
          }
          wanderLinkEl.setAttribute('href', wander.href);
          wanderLinkEl.textContent = wander.cta || 'Take This Walk';
        }
      })();
    </script>`,
    site,
    nav,
    `${site.domain}/`,
    config,
    banner,
    '',
    '',
    {},
    'body'
  );
}
function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderThemesPage(page, site, nav, config, banner, libraryIndex, themeDiscovery) {
  const booksById = new Map(((libraryIndex && libraryIndex.books) || []).map((book) => [String(book.id || '').toUpperCase(), book]));
  const themes = ((themeDiscovery && themeDiscovery.values ? Array.from(themeDiscovery.values()) : []) || []).map((entry) => ({
    theme: entry.theme,
    key: String(entry.theme || '').trim().toLowerCase(),
    books: (entry.books || []).map((association) => {
      const book = booksById.get(String(association.bookId || '').toUpperCase());
      return book ? { title: book.title, href: book.pageHref || association.bookHref, series: book.series || '' } : null;
    }).filter(Boolean)
  })).sort((first, second) => first.theme.localeCompare(second.theme));
  const themeData = JSON.stringify(themes).replace(/</g, '\\u003c');
  const directory = themes.map((entry) => `<a class="start-here-item" data-theme-entry data-theme-key="${escapeHtml(entry.key)}" href="themes.html?theme=${encodeURIComponent(entry.key)}"><h3>${escapeHtml(entry.theme)}</h3><p>${entry.books.length} ${entry.books.length === 1 ? 'book' : 'books'}</p></a>`).join('');
  const options = themes.map((entry) => `<option value="${escapeHtml(entry.key)}">${escapeHtml(entry.theme)} (${entry.books.length})</option>`).join('');
  return renderLayout(page.title, 'Browse the ideas already named in Hawkins Hollow stories.', `<section class="content-card" aria-labelledby="themes-heading"><h2 id="themes-heading">Explore Themes</h2><div class="resource-filter-controls"><label for="theme-search"><strong>Find a theme</strong></label><input id="theme-search" type="search" autocomplete="off" /><label for="theme-filter"><strong>Theme</strong></label><select id="theme-filter"><option value="">Choose a theme</option>${options}</select></div><p id="theme-status" class="story-metadata-line" aria-live="polite"></p><div id="theme-directory" class="start-here-grid">${directory}</div></section><section class="content-card" id="theme-results" hidden aria-live="polite"></section><script>(function(){var themes=${themeData};var select=document.getElementById('theme-filter');var search=document.getElementById('theme-search');var statusEl=document.getElementById('theme-status');var entries=Array.prototype.slice.call(document.querySelectorAll('[data-theme-entry]'));var results=document.getElementById('theme-results');var key=(new URLSearchParams(window.location.search)).get('theme')||'';function safe(value){return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}function filterDirectory(value){var query=String(value||'').trim().toLowerCase();var shown=0;entries.forEach(function(entry){var match=!query||String(entry.getAttribute('data-theme-key')||'').indexOf(query)!==-1;entry.hidden=!match;if(match){shown+=1}});if(query&&statusEl){statusEl.textContent=shown===1?'1 theme matches \u201C'+value+'\u201D.':shown+' themes match \u201C'+value+'\u201D.'}else if(statusEl){statusEl.textContent=''}}function render(value){select.value=value;var entry=themes.find(function(item){return item.key===value});if(!entry){if(value&&statusEl){statusEl.textContent='No theme named \u201C'+value+'\u201D is used in these stories yet.'}results.hidden=true;return}results.hidden=false;results.innerHTML='<h2>'+safe(entry.theme)+'</h2><div class="character-story-list">'+entry.books.map(function(book){return '<article class="character-story-card"><div class="character-story-copy"><h3>'+safe(book.title)+'</h3><p class="story-metadata-line">'+safe(book.series)+'</p><p><a class="character-story-link" href="'+book.href+'">About '+safe(book.title)+' &rarr;</a></p></div></article>'}).join('')+'</div>'}search.addEventListener('input',function(){filterDirectory(search.value)});select.addEventListener('change',function(){var next=new URL(window.location.href);if(select.value){next.searchParams.set('theme',select.value)}else{next.searchParams.delete('theme')}window.history.replaceState({},'',next.toString());render(select.value)});if(key){render(key)}})();</script>`, site, nav, `${site.domain}/themes.html`, config, banner);
}

function renderArticlePage(page, site, nav, config, banner, libraryIndex, amazonLookup, entityIndex = null, publicDiscoveryIndex = null) {
  if (page.slug === 'books') {
    return renderLayout(
      page.title,
      'Choose the kind of reading experience that feels right, then step into that series.',
      `<section class="content-card" aria-labelledby="books-introduction">
      <h2 id="books-introduction">Books</h2>
      <p>Hawkins Hollow stories are organized by reading experience. Begin with the shelf that fits your moment today.</p>
    </section>

    ${renderCompleteBookshelf(publicDiscoveryIndex)}

    <section class="content-card" aria-labelledby="books-doorway">
      <h2 id="books-doorway">Where to begin</h2>
      <p>If this is your first visit, you do not need to choose everything at once. Pick one series and let the next step come naturally.</p>
      <p>
        <a class="button" href="storybook-shelf.html">Start with Storybooks</a>
        <a class="button" href="bedtime-library.html">Try Bedtime Library</a>
        <a class="button" href="themes.html">Explore by Theme</a>
      </p>
    </section>

    <section class="content-card" aria-labelledby="books-series">
      <h2 id="books-series">Browse the Collections</h2>
      <div class="start-here-grid">
        <article class="start-here-item" id="series-storybooks">
          <h3>Storybooks</h3>
          <p><strong>Who it is for:</strong> Families who want shared read-aloud moments.</p>
          <p><strong>Experience:</strong> Gentle illustrated adventures that introduce Hawkins Hollow one memory at a time.</p>
          <a class="button" href="storybook-shelf.html">Explore Storybooks</a>
        </article>

        <article class="start-here-item" id="series-first-readers">
          <h3>First Readers</h3>
          <p><strong>Who it is for:</strong> Children beginning to read with a helper.</p>
          <p><strong>Experience:</strong> Short, approachable stories that build confidence one page at a time.</p>
          <a class="button" href="first-readers.html">Explore First Readers</a>
        </article>

        <article class="start-here-item" id="series-second-readers">
          <h3>Second Readers</h3>
          <p><strong>Who it is for:</strong> Growing readers ready for longer adventures.</p>
          <p><strong>Experience:</strong> Richer stories with deeper threads and warm companionship.</p>
          <a class="button" href="second-readers.html">Explore Second Readers</a>
        </article>

        <article class="start-here-item" id="series-basic-training">
          <h3>Basic Training</h3>
          <p><strong>Who it is for:</strong> Children practicing everyday skills with encouragement.</p>
          <p><strong>Experience:</strong> Story-based confidence for routines, habits, and readiness.</p>
          <a class="button" href="basic-training.html">Explore Basic Training</a>
        </article>

        <article class="start-here-item" id="series-bedtime-library">
          <h3>Bedtime Library</h3>
          <p><strong>Who it is for:</strong> Families winding down at the end of the day.</p>
          <p><strong>Experience:</strong> Quiet pacing and reassuring stories for bedtime moments.</p>
          <a class="button" href="bedtime-library.html">Enter the Bedtime Library</a>
        </article>

        <article class="start-here-item" id="series-growing-together">
          <h3>Growing Together</h3>
          <p><strong>Who it is for:</strong> Families exploring belonging, care, and cooperation.</p>
          <p><strong>Experience:</strong> Heart-forward stories about relationships that deepen over time.</p>
          <a class="button" href="growing-together.html">Explore Growing Together</a>
        </article>

        <article class="start-here-item" id="series-tender-times">
          <h3>Tender Times</h3>
          <p><strong>Who it is for:</strong> Children and caregivers moving through hard days.</p>
          <p><strong>Experience:</strong> Comforting stories designed for reassurance, connection, and hope.</p>
          <a class="button" href="tender-times.html">Explore Tender Times</a>
        </article>

        <article class="start-here-item" id="series-holiday-poems">
          <h3>Holiday Story Poems</h3>
          <p><strong>Who it is for:</strong> Families celebrating seasonal traditions together.</p>
          <p><strong>Experience:</strong> Festive poems and stories for shared celebration and reflection.</p>
          <a class="button" href="holiday-story-poems.html">Explore Holiday Story Poems</a>
        </article>

        <article class="start-here-item" id="series-hero-play-poems">
          <h3>Hero Play Poems</h3>
          <p><strong>Who it is for:</strong> Children who love imagination, courage, and pretend adventure.</p>
          <p><strong>Experience:</strong> Playful poems that encourage confidence and creative thinking.</p>
          <a class="button" href="hero-play-poems.html">Explore Hero Play Poems</a>
        </article>
      </div>
    </section>

    <section class="content-card" aria-labelledby="books-closing">
      <h2 id="books-closing">Looking Ahead</h2>
      <p>Home introduces experiences. Series pages introduce books. Book pages invite you into each story.</p>
      <p>Choose a series, then choose a story.</p>
    </section>

    ${renderSearchSection()}`,
      site,
      nav,
      `${site.domain}/${page.slug}.html`,
      config,
      banner
    );
  }

  if (page.slug === 'start-here') {
    return renderLayout(
      page.title,
      'Welcome to Hawkins Hollow, a gentle storybook world built around family, belonging, courage, kindness, and the quiet moments that help children grow.',
      `${renderStartHereDiscoverySections(publicDiscoveryIndex)}

    <section class="content-card start-here-grownups" aria-labelledby="for-the-grown-ups">
      <h2 id="for-the-grown-ups">For the Grown-Ups</h2>
      <p>Hawkins Hollow books are written for children, but they are also made to support the adults reading beside them. Many books include gentle discussion prompts, family support pages, or small invitations to talk, listen, remember, and connect.</p>
      <p>There is no test at the end and no single correct way to use a Hawkins Hollow story. Read slowly. Pause when a child wants to pause. Return to a favorite page. Let the story become part of your family's own conversation.</p>
    </section>

    <section class="content-card start-here-closing" aria-labelledby="the-porch-light-is-on">
      <h2 id="the-porch-light-is-on">The Porch Light Is On</h2>
      <p>You do not have to explore everything at once. Begin with one story, one character, or one quiet moment that feels like a good fit. Hawkins Hollow will still be here when you come back.</p>
    </section>`,
      site,
      nav,
      `${site.domain}/${page.slug}.html`,
      config,
      banner
    );
  }

  if (page.slug === 'map') {
    const mapPlaces = [
      ...((entityIndex && entityIndex.byType && entityIndex.byType.environments) || []),
      ...((entityIndex && entityIndex.byType && entityIndex.byType.landmarks) || [])
    ]
      .sort((first, second) => String(first.name || first.title || first.id).localeCompare(String(second.name || second.title || second.id)))
      .map((place) => {
        const name = place.name || place.title || place.id || 'Unnamed Place';
        const href = place.entityPageHref || place.href || '';
        const kind = place.type === 'environment' ? 'Place' : 'Landmark';
        const thumbnail = getPlaceThumbnailPath(place);
        const media = thumbnail
          ? `<div class="map-place-media"><img src="${escapeHtml(thumbnail)}" alt="" width="480" height="320" loading="lazy" /></div>`
          : '';
        return href
          ? `<a class="map-place-card" href="${escapeHtml(href)}">${media}<div class="map-place-copy"><p class="map-place-kind">${escapeHtml(kind)}</p><h3>${escapeHtml(name)}</h3><p>Visit this place &rarr;</p></div></a>`
          : '';
      })
      .filter((markup) => Boolean(markup))
      .join('');

    return renderLayout(
      page.title,
      'A story map of Hawkins Hollow where families can wander by place and discover connected stories.',
      `<section class="content-card" aria-labelledby="map-doorway">
      <h2 id="map-doorway">Unfold the Map and Wander</h2>
      <p><strong>Who this is for:</strong> Families who like to explore by place and follow curiosity one path at a time.</p>
      <p><strong>What you can experience:</strong> Orchards, landmarks, and hand-drawn-feeling corners where stories quietly begin.</p>
      <p><strong>Where to begin:</strong> <a href="#map-places">Open Places Around Hawkins Hollow and choose one stop</a></p>
    </section>

    <section class="content-card" aria-labelledby="map-intro">
      <h2 id="map-intro">Come Wander Hawkins Hollow</h2>
      <p>Every path leads somewhere special. Wander through orchards, barns, gardens, and quiet places where stories begin.</p>
      <p>Choose a place and begin there. Children often start with a location, then discover stories, characters, and friendships along the way.</p>
      <p><strong>Tip:</strong> Open any place and look for “Where would you like to wander next?” to keep exploring.</p>
    </section>

    <section class="content-card" aria-labelledby="map-places">
      <h2 id="map-places">Places Around Hawkins Hollow</h2>
      <p class="search-hint">Choose a familiar place and see where the neighborhood leads next.</p>
      <div id="map-places-grid" class="map-grid" aria-live="polite">${mapPlaces || '<p>No places are available yet.</p>'}</div>
    </section>`,
      site,
      nav,
      `${site.domain}/${page.slug}.html`,
      config,
      banner
    );
  }

  return renderLayout(
    page.title,
    page.content,
    `<section class="content-card">
      <p>Grandpa is still setting the table for this part of the Hollow. The path is ready, and the welcome is waiting.</p>
    </section>`,
    site,
    nav,
    `${site.domain}/${page.slug}.html`,
    config,
    banner
  );
}

const FREEBIE_COLLECTIONS = {
  song: {
    contentType: 'song',
    routeDir: 'songs',
    indexRoute: 'kids-songs.html',
    indexTitle: 'Hawkins Hollow Kids Songs',
    indexTagline: 'Singable Hawkins Hollow songs for families to share out loud.',
    itemNoun: 'song',
    itemNounPlural: 'songs',
    textHeading: 'Lyrics',
    aboutHeading: 'About This Song',
    cuesHeading: 'Ways to Join In',
    listenLabel: 'Listen to this song'
  },
  rhyme: {
    contentType: 'rhyme',
    routeDir: 'nursery-rhymes',
    indexRoute: 'nursery-rhymes.html',
    indexTitle: 'Hawkins Hollow Nursery Rhymes',
    indexTagline: 'Short, bouncy Hawkins Hollow rhymes for little ones to say together.',
    itemNoun: 'nursery rhyme',
    itemNounPlural: 'nursery rhymes',
    textHeading: 'Rhyme',
    aboutHeading: 'About This Rhyme',
    cuesHeading: 'Ways to Join In',
    listenLabel: 'Watch this nursery rhyme'
  }
};

// These identify the piece rather than help a visitor decide, so they stay out of the compact About panel.
const FREEBIE_ABOUT_HIDDEN_LABELS = new Set(['series', 'format', 'mode']);

function getFreebieCollection(record) {
  return FREEBIE_COLLECTIONS[String(record && record.contentType) === 'rhyme' ? 'rhyme' : 'song'];
}

function getFreebieSlug(record) {
  const safeId = String(record.canonicalId || '')
    .replace(/[^A-Za-z0-9+-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const safeTitle = String(record.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return safeTitle ? `${safeId}-${safeTitle}` : safeId;
}

function getFreebieDetailHref(record) {
  return `${getFreebieCollection(record).routeDir}/${getFreebieSlug(record)}.html`;
}

function getFreebieLegacyBookHref(record) {
  return `books/${getFreebieSlug(record)}.html`;
}

function getFreebieIllustrationHref(record) {
  return record.illustrationPublished ? record.illustrationUrl : '';
}

function renderFreebieTextSection(record, collection) {
  const stanzas = (record.text || [])
    .map((stanza) => {
      const label = stanza.label ? `<p class="story-metadata-line">${escapeHtml(stanza.label)}</p>` : '';
      const lines = (stanza.lines || []).map((line) => escapeHtml(line)).join('<br />');
      return `${label}${lines ? `<p class="freebie-stanza">${lines}</p>` : ''}`;
    })
    .join('');

  return `<section class="content-card" aria-labelledby="freebie-text">
      <h2 id="freebie-text">${collection.textHeading}</h2>
      <div class="freebie-text">${stanzas}</div>
    </section>`;
}

function renderFreebieVideoPlayer(videoId, label, title) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) return '';
  return `<p><button class="button freebie-video-launch" type="button" aria-haspopup="dialog" data-video-id="${videoId}" data-video-title="${escapeHtml(title)}">${label}</button></p>
    <dialog class="freebie-player-dialog" aria-labelledby="freebie-player-heading" aria-modal="true">
      <div class="freebie-player-header">
        <h2 id="freebie-player-heading">${escapeHtml(title)}</h2>
        <form method="dialog"><button class="button freebie-player-close" type="submit">Close video</button></form>
      </div>
      <div class="freebie-player-frame"></div>
    </dialog>
    <script>
      (function () {
        var dialog = document.querySelector('.freebie-player-dialog');
        var frame = document.querySelector('.freebie-player-frame');
        var closeButton = document.querySelector('.freebie-player-close');
        var opener = null;
        if (!dialog || !frame || !closeButton || typeof dialog.showModal !== 'function') return;

        document.addEventListener('keydown', function (event) {
          if (event.key === 'Escape' && dialog.open) {
            event.preventDefault();
            dialog.close();
          }
        });
        document.querySelectorAll('.freebie-video-launch').forEach(function (button) {
          button.addEventListener('click', function () {
            var videoId = button.getAttribute('data-video-id') || '';
            if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
            opener = button;
            var iframe = document.createElement('iframe');
            iframe.src = 'https://www.youtube-nocookie.com/embed/' + videoId + '?autoplay=1';
            iframe.title = 'YouTube video player for ' + (button.getAttribute('data-video-title') || 'Hawkins Hollow');
            iframe.allow = 'encrypted-media; picture-in-picture; fullscreen';
            iframe.referrerPolicy = 'strict-origin-when-cross-origin';
            iframe.loading = 'eager';
            frame.replaceChildren(iframe);
            dialog.showModal();
            closeButton.focus();
          });
        });

        dialog.addEventListener('click', function (event) {
          if (event.target === dialog) dialog.close();
        });
        dialog.addEventListener('close', function () {
          frame.replaceChildren();
          if (opener) opener.focus();
          opener = null;
        });
      })();
    </script>`;
}

function renderFreebieDetailPage(record, routing, site, nav, config, banner, discoveryRecord = null, characters = [], entities = []) {
  const collection = getFreebieCollection(record);
  const title = String(record.title || record.canonicalId);
  const metaDescription = getFreebieMetaDescription(record, collection);
  const canonicalUrl = `${site.domain}/${getFreebieDetailHref(record)}`;
  const illustrationHref = getFreebieIllustrationHref(record);
  const detailBanner = illustrationHref
    ? {
        ...(banner || {}),
        image: illustrationHref,
        imageIsExternal: true,
        imageVerified: record.illustrationPublished === true,
        bannerId: 'freebie-title-art',
        alt: `Title illustration for ${title}`
      }
    : banner;
  const videoId = routing && /^[A-Za-z0-9_-]{11}$/.test(String(routing.videoId || ''))
    ? routing.videoId
    : '';
  const youtubeUrl = videoId ? `https://youtu.be/${videoId}` : '';

  const aboutRows = (record.infoFields || [])
    .filter((field) => !FREEBIE_ABOUT_HIDDEN_LABELS.has(field.key))
    .map((field) => `<p><strong>${escapeHtml(field.label)}:</strong> ${escapeHtml(field.value)}</p>`)
    .join('');
  const cues = (record.cues || []).map((cue) => `<li>${escapeHtml(cue)}</li>`).join('');
  const description = record.description
    ? `<p>${escapeHtml(record.description)}</p>`
    : '';
  const creativeWorkJsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CreativeWork',
    name: title,
    identifier: record.canonicalId,
    url: canonicalUrl,
    description: metaDescription,
    genre: collection.itemNoun
  }).replace(/</g, '\\u003c');
  const characterById = new Map((characters || [])
    .filter((character) => character && character.published !== false && character.slug)
    .map((character) => [String(character.identity && character.identity.canonicalId || '').toUpperCase(), character]));
  const entityByKey = new Map((entities || [])
    .map((entity) => [`${String(entity.type || '').toLowerCase()}:${String(entity.id || '').toUpperCase()}`, entity]));
  const relatedDestinations = new Map();
  for (const participant of (discoveryRecord && discoveryRecord.participants) || []) {
    const character = characterById.get(String(participant.canonicalId || '').toUpperCase());
    if (!character) continue;
    relatedDestinations.set(`../characters/${character.slug}.html`, character.name || participant.name);
  }
  for (const place of (discoveryRecord && discoveryRecord.canonicalLocations) || []) {
    if (String(place.id || '').toUpperCase() === 'ENV-0032') continue;
    const entity = entityByKey.get(`${String(place.type || '').toLowerCase()}:${String(place.id || '').toUpperCase()}`);
    const href = entity && (entity.entityPageHref || entity.href);
    if (href) relatedDestinations.set(`../${href}`, entity.name || entity.title || place.name);
  }
  const relatedPaths = relatedDestinations.size
    ? `<section class="content-card" aria-labelledby="freebie-related-paths">
      <h2 id="freebie-related-paths">Follow a neighbor or place</h2>
      <ul>${Array.from(relatedDestinations, ([href, label]) => `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></li>`).join('')}</ul>
    </section>`
    : '';

  return renderLayout(
    title,
    metaDescription,
    `<section class="content-card" aria-labelledby="freebie-arrival">
      <p class="eyebrow">${collection.indexTitle}</p>
      <h1 id="freebie-arrival">${escapeHtml(title)}</h1>
      <p class="story-metadata-line">${escapeHtml(record.canonicalId)}</p>
      ${description}
      ${record.centralHook ? `<p><strong>The part everyone joins:</strong> ${escapeHtml(record.centralHook)}</p>` : ''}
      ${videoId ? renderFreebieVideoPlayer(videoId, collection.contentType === 'song' ? 'Play Song' : 'Watch Rhyme', title) : ''}
      ${youtubeUrl ? `<p><a class="button" href="${youtubeUrl}" target="_blank" rel="noopener noreferrer">${collection.listenLabel}</a></p>` : ''}
    </section>

    ${renderFreebieTextSection(record, collection)}

    <section class="content-card" aria-labelledby="freebie-about">
      <h2 id="freebie-about">${collection.aboutHeading}</h2>
      ${aboutRows}
      ${cues ? `<h3>${collection.cuesHeading}</h3><ul>${cues}</ul>` : ''}
    </section>

    ${relatedPaths}

    <section class="content-card" aria-labelledby="freebie-continue">
      <h2 id="freebie-continue">Keep Exploring Hawkins Hollow</h2>
      <p>
        <a class="button" href="../${collection.indexRoute}">More ${collection.itemNounPlural}</a>
        <a class="button" href="../books.html">Browse books</a>
        <a class="button" href="../characters.html">Meet the neighbors</a>
        <a href="../start-here.html">Choose another path</a>
      </p>
    </section>
    <script type="application/ld+json">${creativeWorkJsonLd}</script>`,
    site,
    nav,
    canonicalUrl,
    config,
    detailBanner,
    '../',
    '',
    { socialImageBanner: illustrationHref ? detailBanner : null },
    'body'
  );
}

function renderFreebieSearchSection(collection) {
  const inputId = `freebie-search-${collection.contentType}`;
  return `<section class="content-card freebie-search" aria-labelledby="${inputId}-heading">
      <h2 id="${inputId}-heading">Find a ${collection.itemNoun}</h2>
      <div class="freebie-search-row">
        <label class="visually-hidden" for="${inputId}">Search ${collection.itemNounPlural} by title, catalog ID, character, place, or theme</label>
        <input id="${inputId}" class="search-input" type="search" autocomplete="off" placeholder="Title, ID, character, place, or theme" />
        <button class="button freebie-search-clear" type="button">Clear</button>
      </div>
      <p class="freebie-search-status" role="status" aria-live="polite">Loading search…</p>
      <p class="freebie-search-empty" hidden>No ${collection.itemNounPlural} matched that search. Try another word or clear your search.</p>
    </section>

    <script>
      (function () {
        function initialize() {
        var collectionType = '${collection.contentType}';
        var input = document.getElementById('${inputId}');
        var clearButton = document.querySelector('.freebie-search-clear');
        var status = document.querySelector('.freebie-search-status');
        var emptyState = document.querySelector('.freebie-search-empty');
        var cards = Array.prototype.slice.call(document.querySelectorAll('[data-freebie-search-card]'));
        if (!input || !clearButton || !status || !emptyState) return;

        function normalizeText(value) {
          return String(value || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '')
            .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\\s+/g, ' ');
        }

        function parseIdQuery(value) {
          var compact = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
          var expectedMode = collectionType === 'song' ? 'S' : 'R';
          var match = /^HH([SR])(\\d{1,4})$/.exec(compact);
          if (match) {
            return { recognized: true, id: match[1] === expectedMode ? 'HH-' + match[1] + '-' + match[2].padStart(4, '0') : '' };
          }
          match = /^(\\d{1,4})$/.exec(compact);
          return match
            ? { recognized: true, id: 'HH-' + expectedMode + '-' + match[1].padStart(4, '0') }
            : { recognized: false, id: '' };
        }

        var searchRecordById = new Map();
        var searchVocabulary = { participants: [], uniqueParticipantFirstNames: [], places: [], literalLocations: [] };
        var indexReady = false;
        function updateResults() {
          var query = input.value.trim();
          if (!indexReady) {
            status.textContent = 'Loading search…';
            return;
          }
          var normalizedQuery = normalizeText(query);
          var terms = normalizedQuery ? normalizedQuery.split(' ') : [];
          var idQuery = parseIdQuery(query);
          var structuredKinds = new Set();
          var participantNames = searchVocabulary.participants.map(function (participant) { return normalizeText(participant.name); });
          if (participantNames.indexOf(normalizedQuery) !== -1 || searchVocabulary.uniqueParticipantFirstNames.indexOf(normalizedQuery) !== -1) {
            structuredKinds.add('participants');
          }
          var locationNames = searchVocabulary.places.map(function (place) { return normalizeText(place.name); })
            .concat(searchVocabulary.literalLocations.map(normalizeText));
          if (locationNames.some(function (name) { return name === normalizedQuery || name.indexOf(normalizedQuery + ' ') === 0; })) {
            structuredKinds.add('locations');
          }
          var visibleCount = 0;
          cards.forEach(function (card) {
            var id = card.getAttribute('data-canonical-id') || '';
            var searchRecord = searchRecordById.get(id) || {};
            var participantMatch = structuredKinds.has('participants')
              && (searchRecord.participants || []).some(function (participant) {
                var name = normalizeText(participant.name);
                return name === normalizedQuery || (!normalizedQuery.includes(' ') && name.split(' ')[0] === normalizedQuery);
              });
            var routeNames = (searchRecord.literalLocations || []).concat((searchRecord.canonicalLocations || []).map(function (place) { return place.name; }));
            var locationMatch = structuredKinds.has('locations')
              && routeNames.some(function (name) {
                var normalizedName = normalizeText(name);
                return normalizedName === normalizedQuery || normalizedName.indexOf(normalizedQuery + ' ') === 0;
              });
            var matches = !query || (idQuery.recognized
              ? id === idQuery.id
              : (structuredKinds.size > 0
                ? participantMatch || locationMatch
                : terms.every(function (term) { return String(searchRecord.searchText || '').includes(term); })));
            card.hidden = !matches;
            if (matches) visibleCount += 1;
          });
          status.textContent = query
            ? 'Showing ' + visibleCount + ' of ' + cards.length + ' ${collection.itemNounPlural}.'
            : 'Showing all ' + cards.length + ' ${collection.itemNounPlural}.';
          emptyState.hidden = !query || visibleCount > 0;
        }

        fetch('generated/search-index.json')
          .then(function (response) {
            if (!response.ok) throw new Error('Search index unavailable');
            return response.json();
          })
          .then(function (payload) {
            searchVocabulary = payload.freebieSearch && payload.freebieSearch.vocabulary
              ? payload.freebieSearch.vocabulary
              : searchVocabulary;
            (payload.records || []).filter(function (record) {
              return record.type === collectionType;
            }).forEach(function (record) {
              searchRecordById.set(record.id, record);
            });
            indexReady = true;
            updateResults();
          })
          .catch(function () {
            input.disabled = true;
            clearButton.disabled = true;
            status.textContent = 'Search is unavailable right now. The full collection is still shown.';
          });

        input.addEventListener('input', updateResults);
        clearButton.addEventListener('click', function () {
          input.value = '';
          updateResults();
          input.focus();
        });
        }

        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', initialize, { once: true });
        } else {
          initialize();
        }
      })();
    </script>`;
}

function renderFreebieIndexPage(collection, records, routingById, site, nav, config, banner) {
  const cards = records
    .map((record) => {
      const illustrationHref = getFreebieIllustrationHref(record);
      const routing = routingById.get(record.canonicalId);
      const hasVideo = Boolean(routing && routing.youtubeUrl);
      const media = illustrationHref
        ? `<img src="${illustrationHref}" alt="Title illustration for ${escapeHtml(record.title)}" loading="lazy" width="110" height="150" />`
        : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
      return `<article class="character-story-card" data-freebie-search-card data-canonical-id="${escapeHtml(record.canonicalId)}">
        <div class="character-story-media">${media}</div>
        <div class="character-story-copy">
          <h3>${escapeHtml(record.title)}</h3>
          <p class="story-metadata-line">${escapeHtml(record.canonicalId)}${hasVideo ? ' &middot; Recording available' : ''}</p>
          ${record.description ? `<p>${escapeHtml(record.description)}</p>` : ''}
          <p><a class="character-story-link" href="${getFreebieDetailHref(record)}">Open ${escapeHtml(record.title)} &rarr;</a></p>
        </div>
      </article>`;
    })
    .join('');

  return renderLayout(
    collection.indexTitle,
    collection.indexTagline,
    `<section class="content-card" aria-labelledby="freebie-index-doorway">
      <p class="eyebrow">${collection.indexTitle}</p>
      <h1 id="freebie-index-doorway">${collection.indexTitle}</h1>
      <p>${collection.indexTagline}</p>
      <p>Every ${collection.itemNoun} below can be read aloud together right now. When a recording is ready, a listening link appears on that page.</p>
    </section>

    ${renderFreebieSearchSection(collection)}

    <section class="content-card" aria-labelledby="freebie-index-list">
      <h2 id="freebie-index-list">Choose a ${collection.itemNoun}</h2>
      <div class="character-story-list">${cards}</div>
    </section>`,
    site,
    nav,
    `${site.domain}/${collection.indexRoute}`,
    config,
    banner,
    '',
    '',
    {},
    'body'
  );
}

function renderFreebieMigrationStub(record, site) {
  const destination = `${String(site.domain || '').replace(/\/$/, '')}/${getFreebieDetailHref(record)}`;
  const relativeDestination = `../${getFreebieDetailHref(record)}`;
  const title = escapeHtml(String(record.title || record.canonicalId));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="refresh" content="0; url=${relativeDestination}" />
<link rel="canonical" href="${destination}" />
<meta name="robots" content="noindex, follow" />
<title>${title} has moved</title>
</head>
<body>
<p>${title} now lives on its own page.</p>
<p><a href="${relativeDestination}">Continue to ${title}</a></p>
</body>
</html>
`;
}

function renderCharactersPage(site, nav, charactersData, config, banner) {
  const cards = charactersData.characters
    .filter((character) => character.published !== false)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map(
        (character) => `<a class="character-card" href="characters/${character.slug}.html" aria-label="Meet ${character.name}">
          <div class="character-card-media">
            <img class="character-hero-thumb" src="${character.heroImage.replace(/^\//, '')}" alt="" width="320" height="320" loading="lazy" />
          </div>
          <div class="character-card-copy">
            <h3>${character.name}</h3>
            <p>${character.description}</p>
          </div>
        </a>`
    )
    .join('');

  return renderLayout(
    'Meet the Friends of Hawkins Hollow',
    'Every Hawkins Hollow story begins with someone worth knowing.',
    `<section class="content-card" aria-labelledby="characters-doorway">
      <h2 id="characters-doorway">Meet a Neighbor First</h2>
      <p><strong>Who this is for:</strong> Children and grown-ups looking for a familiar friend to begin with.</p>
      <p><strong>What you can experience:</strong> Distinct voices, everyday personalities, and relationships that make the Hollow feel lived in.</p>
      <p><strong>Where to begin:</strong> <a href="#characters-youll-meet">Choose one friend and spend a few minutes getting to know them</a></p>
    </section>

    <section class="content-card" aria-labelledby="characters-introduction">
      <h2 id="characters-introduction">Meet the Friends of Hawkins Hollow</h2>
      <p>Every Hawkins Hollow story begins with someone worth knowing.</p>
      <p>Some are adventurous. Some are quiet. Some ask questions. Some listen carefully. Some need encouragement. Some discover they can encourage someone else.</p>
      <p>Together they make Hawkins Hollow a place where every child can find someone who feels familiar.</p>
    </section>

    <section class="content-card" aria-labelledby="community-of-many-voices">
      <h2 id="community-of-many-voices">A Community of Many Voices</h2>
      <p>Children in Hawkins Hollow are different from one another in personality, interests, abilities, families, and experiences.</p>
      <p>Every character brings something valuable to the community, and every story reminds us that kindness, patience, courage, and belonging often grow through everyday moments.</p>
    </section>

    <section class="content-card" aria-labelledby="characters-youll-meet">
      <h2 id="characters-youll-meet">Characters You'll Meet</h2>
      <div class="character-grid">${cards}</div>
    </section>

    <section class="content-card" aria-labelledby="more-friends-are-waiting">
      <h2 id="more-friends-are-waiting">More Friends Are Waiting</h2>
      <p>Hawkins Hollow continues to grow with every new story.</p>
      <p>As additional books are published, more characters, families, and familiar places will find their home here.</p>
    </section>

    <section class="content-card" aria-labelledby="every-story-begins-with-someone">
      <h2 id="every-story-begins-with-someone">Every Story Begins with Someone</h2>
      <p>Whether you begin with a favorite character or discover someone new along the way, every Hawkins Hollow story offers another opportunity to listen, imagine, and grow together.</p>
    </section>`,
    site,
    nav,
    `${site.domain}/characters.html`,
    config,
    banner
  );
}

// Experience templates transform content objects into visitor-centered journeys.
function renderCharacterExperiencePage(experience, site, nav, config, banner, freebieAssociations = [], characterConnectionHref = '') {
  const character = experience.character;
  const profile = experience.profile;
  const characterName = String(character.name || character.slug || experience.canonicalId || 'This friend').trim();
  const characterFirstName = characterName.split(' ')[0];
  const freebieAssociationSection = renderFreebieAssociationSections(freebieAssociations, {
    hrefPrefix: '../',
    idPrefix: `character-${character.slug}-freebies`
  });

  const relatedStoryCards = (experience.relatedStoriesPreview || experience.relatedStories || [])
    .map((story) => {
      const coverImage = story.coverImage
        ? `<img src="../${story.coverImage}" alt="${imageAlt('cover', story.title)}" loading="lazy" width="110" height="150" />`
        : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
      const description = story.description
        ? story.description
        : `${characterFirstName} is part of this gentle Hawkins Hollow story.`;
      const guidanceLine = getStoryGuidanceLine(story, 3);
      return `<article class="character-story-card">
        <div class="character-story-media">${coverImage}</div>
        <div class="character-story-copy">
          <h3>${story.title}</h3>
          <p>${description}</p>
          ${guidanceLine ? `<p class="story-metadata-line">${guidanceLine}</p>` : ''}
          <p><a class="character-story-link" href="../${story.href}">About ${story.title} &rarr;</a></p>
        </div>
      </article>`;
    })
    .join('');

  const bookDiscoveryCards = (experience.bookDiscovery || []).slice(0, 6).map((book) => {
    const coverImage = book.coverImage
      ? `<img src="../${book.coverImage}" alt="${imageAlt('cover', book.title)}" loading="lazy" width="110" height="150" />`
      : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
    const description = book.description ? `<p>${escapeHtml(book.description)}</p>` : '';
    return `<article class="character-story-card"><div class="character-story-media">${coverImage}</div><div class="character-story-copy"><h3>${book.title}</h3>${description}<p class="story-metadata-line">${book.series || 'Hawkins Hollow'}</p><p><a class="character-story-link" href="../${book.href}">About ${book.title} &rarr;</a></p></div></article>`;
  }).join('');
  const bookDiscoverySection = bookDiscoveryCards
    ? `<section class="content-card" aria-labelledby="character-books">
      <h2 id="character-books">Books Featuring This Character</h2>
      <div class="character-story-list">${bookDiscoveryCards}</div>
    </section>`
    : '';

  const relatedPlacesCards = (experience.relatedPlacesPreview || experience.relatedPlaces || [])
    .map((place) => {
      const placeName = String(place && place.name ? place.name : 'A familiar place');
      const placeKind = String(place && place.kind ? place.kind : 'Place');
      const placeDescription = String(place && place.blurb ? place.blurb : `${characterFirstName} often slows down here and takes in what matters.`);
      const placeHref = place && place.href ? place.href : '../map.html';
      const placeImage = place && place.image ? String(place.image).replace(/^\//, '') : '';
      const mediaHtml = placeImage
        ? `<img src="../${placeImage}" alt="${imageAlt('place', placeName, placeImage)}" loading="lazy" width="110" height="150" />`
        : '<div class="character-story-thumb-placeholder place-thumb" aria-hidden="true"></div>';
      return `<article class="character-story-card">
        <div class="character-story-media">${mediaHtml}</div>
        <div class="character-story-copy">
          <p class="character-neighbor-tag">${placeKind}</p>
          <h3>${placeName}</h3>
          <p>${placeDescription}</p>
          <p><a class="character-story-link" href="${placeHref}">Visit ${placeName} &rarr;</a></p>
        </div>
      </article>`;
    })
    .join('');

  const relatedPeopleCards = (experience.relatedPeoplePreview || experience.relatedPeople || []).length > 0
    ? `<div class="character-neighbor-list">${(experience.relatedPeoplePreview || experience.relatedPeople || []).map((person) => {
      const neighborName = String(person && person.name ? person.name : 'Neighbor');
      const neighborFirstName = neighborName.split(' ')[0];
      const relationshipTag = person && person.relationshipTag ? person.relationshipTag : 'Neighbor to meet';
      const blurb = person && person.blurb
        ? person.blurb
        : `${neighborFirstName} is part of this friendly corner of Hawkins Hollow.`;
      const title = person && person.href
        ? `<h3><a href="${person.href}">${neighborName}</a></h3>`
        : `<h3>${neighborName}</h3>`;
      const visitLink = person && person.href
        ? `<p><a class="character-story-link" href="${person.href}">Visit ${neighborFirstName}'s page &rarr;</a></p>`
        : '';
      return `<article class="character-neighbor-card">
        <p class="character-neighbor-tag">${relationshipTag}</p>
        ${title}
        <p>${blurb}</p>
        ${visitLink}
      </article>`;
    }).join('')}</div>`
    : '<p>More friendships will appear here as the Hollow keeps growing.</p>';

  const relatedRelationshipCards = (experience.relatedRelationshipsPreview || []).length > 0
    ? `<div class="character-neighbor-list">${experience.relatedRelationshipsPreview.map((relationship) => {
      const relationshipName = String(relationship && relationship.name ? relationship.name : 'Neighborhood connection');
      const relationshipTag = String(relationship && relationship.relationshipTag ? relationship.relationshipTag : 'Shared connection');
      const relationshipDescription = String(relationship && relationship.blurb ? relationship.blurb : 'A meaningful connection in Hawkins Hollow.');
      const relationshipLink = relationship && relationship.href
        ? `<p><a class="character-story-link" href="${relationship.href}">Visit this connection &rarr;</a></p>`
        : '';
      return `<article class="character-neighbor-card">
        <p class="character-neighbor-tag">${relationshipTag}</p>
        <h3>${relationshipName}</h3>
        <p>${relationshipDescription}</p>
        ${relationshipLink}
      </article>`;
    }).join('')}</div>`
    : '';

  const relatedPlaceCards = relatedPlacesCards.length > 0
    ? `<div class="character-story-list">${relatedPlacesCards}</div>`
    : '<p>Favorite places will be added as new memories are shared.</p>';

  const hasStoryContinuation = (experience.relatedStoriesAll || []).length > 0;
  const hasPeopleContinuation = (experience.relatedPeopleAll || []).length > 0;
  const hasPlacesContinuation = (experience.relatedPlacesAll || []).length > 0;
  const hasRelationshipsContinuation = (experience.relatedRelationshipsAll || []).length > 0;

  const storyContinuationLink = hasStoryContinuation
    ? `<p class="section-continue"><a class="button" href="${character.slug}-stories.html">Find more stories with ${characterFirstName} &rarr;</a></p>`
    : '';
  const peopleContinuationLink = hasPeopleContinuation
    ? `<p class="section-continue"><a class="button" href="${character.slug}-people.html">Meet more of ${characterFirstName}'s friends &rarr;</a></p>`
    : '';
  const placesContinuationLink = hasPlacesContinuation
    ? `<p class="section-continue"><a class="button" href="${character.slug}-places.html">See where else ${characterFirstName} spends time &rarr;</a></p>`
    : '';
  const relationshipsContinuationLink = hasRelationshipsContinuation
    ? `<p class="section-continue"><a class="button" href="${character.slug}-relationships.html">Learn more about ${characterFirstName}'s connections &rarr;</a></p>`
    : '';
  const connectionDiscoveryLink = characterConnectionHref
    ? `<p><a class="button" href="../${characterConnectionHref}">Explore ${characterName}'s connections &rarr;</a></p>`
    : '';

  const delightFact = `${characterFirstName} is one of the neighbors children often return to when they want a familiar friend.`;

  const warmDescription = experience.description
    ? experience.description
    : `${characterName} is part of the welcoming community that makes Hawkins Hollow feel like home.`;

  return renderLayout(
    character.name || characterName,
    warmDescription,
    `<section class="content-card" aria-labelledby="character-arrival">
      <img class="character-hero-full" src="../${experience.heroImage.replace(/^\//, '')}" alt="${imageAlt('portrait', character.name || characterName, experience.heroImage)}" width="640" height="640" />
      <h1 id="character-arrival">${profile.arrivalHeading}</h1>
      <p>${profile.arrivalBody}</p>
      <p><strong>This visit should feel:</strong> ${experience.visitorFeeling}</p>
      <p><strong>Where to go next:</strong> Continue from the story you just read and choose the next place, person, or memory to follow.</p>
      <p>
        <a class="button" href="../books.html">Browse more books</a>
        <a class="button" href="../characters.html">Meet more friends</a>
      </p>
    </section>

    ${bookDiscoverySection}
    ${storyContinuationLink}
  ${freebieAssociationSection}

    <section class="content-card" aria-labelledby="character-people">
      <h2 id="character-people">${profile.friendHeading}</h2>
      ${relatedPeopleCards}
      ${peopleContinuationLink}
    </section>

    ${(hasPlacesContinuation ? `<section class="content-card" aria-labelledby="character-wander">
      <h2 id="character-wander">${profile.placeHeading}</h2>
      ${relatedPlaceCards}
      ${placesContinuationLink}
    </section>` : '')}

    ${(relatedRelationshipCards || connectionDiscoveryLink) ? `<section class="content-card" aria-labelledby="character-connections">
      <h2 id="character-connections">Connections around ${characterFirstName}</h2>
      ${relatedRelationshipCards ? `<p>These are a few of the shared paths that help ${characterFirstName}'s world feel connected.</p>` : ''}
      ${relatedRelationshipCards}
      ${relationshipsContinuationLink}
      ${connectionDiscoveryLink}
    </section>` : ''}

    <section class="content-card" aria-labelledby="character-discovery">
      <h2 id="character-discovery">${profile.discoveryHeading}</h2>
      <p>${profile.discoveryLine}</p>
      <p>${delightFact}</p>
    </section>

    <section class="content-card" aria-labelledby="character-next">
      <h2 id="character-next">${profile.nextHeading}</h2>
      <p>${profile.nextLine}</p>
      <p>
        <a class="button" href="../start-here.html">Explore Hawkins Hollow</a>
        <a class="button" href="../books.html">Browse books</a>
        <a class="button" href="../map.html">Visit a place</a>
        <a class="button" href="../community.html">Join the community</a>
      </p>
    </section>`,
    site,
    nav,
    `${site.domain}/characters/${character.slug}.html`,
    config,
    banner,
    '../',
    '',
    {},
    'body'
  );
}

function renderCharacterContinuationPage(experience, continuationType, site, nav, config, banner, robots = '') {
  const character = experience.character;
  const profile = experience.profile;
  const characterName = String(character.name || character.slug || 'This friend').trim();
  const firstName = characterName.split(' ')[0];

  let pageTitle = '';
  let pageDescription = '';
  let sectionHeading = '';
  let introLine = '';
  let cardsHtml = '';

  if (continuationType === 'stories') {
    pageTitle = `Stories with ${characterName}`;
    pageDescription = `Settle in with ${characterName} and discover more stories from this part of Hawkins Hollow.`;
    sectionHeading = `Settle in with ${firstName}.`;
    introLine = `These stories help you keep walking through ${firstName}'s world one gentle page at a time.`;
    cardsHtml = (experience.relatedStoriesAll || []).map((story) => {
      const coverImage = story.coverImage
        ? `<img src="../${story.coverImage}" alt="${imageAlt('cover', story.title)}" loading="lazy" width="110" height="150" />`
        : '<div class="character-story-thumb-placeholder" aria-hidden="true"></div>';
      const description = story.description ? `<p>${story.description}</p>` : '';
      const guidanceLine = getStoryGuidanceLine(story, 3);
      return `<article class="character-story-card">
        <div class="character-story-media">${coverImage}</div>
        <div class="character-story-copy">
          <h3>${story.title}</h3>
          ${description}
          ${guidanceLine ? `<p class="story-metadata-line">${guidanceLine}</p>` : ''}
          <p><a class="character-story-link" href="../${story.href}">About ${story.title} &rarr;</a></p>
        </div>
      </article>`;
    }).join('');
  } else if (continuationType === 'places') {
    pageTitle = `Walk with ${characterName}`;
    pageDescription = `Come walk with ${characterName} and visit places that help tell this neighbor's story.`;
    sectionHeading = `Come walk with ${firstName}.`;
    introLine = `These are some of the places that help tell ${firstName}'s story.`;
    cardsHtml = (experience.relatedPlacesAll || []).map((place) => {
      const placeName = String(place && place.name ? place.name : 'A familiar place');
      const placeKind = String(place && place.kind ? place.kind : 'Place');
      const placeDescription = String(place && place.blurb ? place.blurb : `${firstName} often slows down here and takes in what matters.`);
      const placeHref = place && place.href ? place.href : '../map.html';
      const placeImage = place && place.image ? String(place.image).replace(/^\//, '') : '';
      const mediaHtml = placeImage
        ? `<img src="../${placeImage}" alt="${imageAlt('place', placeName, placeImage)}" loading="lazy" width="110" height="150" />`
        : '<div class="character-story-thumb-placeholder place-thumb" aria-hidden="true"></div>';
      return `<article class="character-story-card">
        <div class="character-story-media">${mediaHtml}</div>
        <div class="character-story-copy">
          <p class="character-neighbor-tag">${placeKind}</p>
          <h3>${placeName}</h3>
          <p>${placeDescription}</p>
          <p><a class="character-story-link" href="${placeHref}">Visit ${placeName} &rarr;</a></p>
        </div>
      </article>`;
    }).join('');
  } else if (continuationType === 'people') {
    pageTitle = `Friends of ${characterName}`;
    pageDescription = `Spend a little more time with ${characterName} by meeting neighbors from this shared corner of Hawkins Hollow.`;
    sectionHeading = `Spend a little more time with ${firstName}.`;
    introLine = `These neighbors are part of the friendships that make ${firstName}'s world feel lived in.`;
    cardsHtml = (experience.relatedPeopleAll || []).map((person) => {
      const neighborName = String(person && person.name ? person.name : 'Neighbor');
      const neighborFirstName = neighborName.split(' ')[0];
      const relationshipTag = String(person && person.relationshipTag ? person.relationshipTag : 'Neighbor to meet');
      const blurb = String(person && person.blurb ? person.blurb : `${neighborFirstName} is part of this friendly corner of Hawkins Hollow.`);
      const title = person && person.href
        ? `<h3><a href="${person.href}">${neighborName}</a></h3>`
        : `<h3>${neighborName}</h3>`;
      const visitLink = person && person.href
        ? `<p><a class="character-story-link" href="${person.href}">Visit ${neighborFirstName}'s page &rarr;</a></p>`
        : '';
      return `<article class="character-neighbor-card">
        <p class="character-neighbor-tag">${relationshipTag}</p>
        ${title}
        <p>${blurb}</p>
        ${visitLink}
      </article>`;
    }).join('');
    cardsHtml = cardsHtml ? `<div class="character-neighbor-list">${cardsHtml}</div>` : '';
  } else {
    pageTitle = `Connections around ${characterName}`;
    pageDescription = `Shared relationship moments that help connect ${characterName}'s neighborhood.`;
    sectionHeading = `See how ${firstName}'s world connects.`;
    introLine = `These relationship pages show how neighbors, places, and shared moments gather around ${firstName}.`;
    cardsHtml = (experience.relatedRelationshipsAll || []).map((relationship) => {
      const relationshipName = String(relationship && relationship.name ? relationship.name : 'Neighborhood connection');
      const relationshipTag = String(relationship && relationship.relationshipTag ? relationship.relationshipTag : 'Shared connection');
      const relationshipDescription = String(relationship && relationship.blurb ? relationship.blurb : 'A meaningful connection in Hawkins Hollow.');
      const relationshipLink = relationship && relationship.href
        ? `<p><a class="character-story-link" href="${relationship.href}">Visit this connection &rarr;</a></p>`
        : '';
      return `<article class="character-neighbor-card">
        <p class="character-neighbor-tag">${relationshipTag}</p>
        <h3>${relationshipName}</h3>
        <p>${relationshipDescription}</p>
        ${relationshipLink}
      </article>`;
    }).join('');
    cardsHtml = cardsHtml ? `<div class="character-neighbor-list">${cardsHtml}</div>` : '';
  }

  const contentHtml = cardsHtml
    ? cardsHtml
    : '<p>More paths are being prepared as Hawkins Hollow keeps growing.</p>';

  const bridgeNeighbor = (experience.relatedPeopleAll || []).find(
    (person) => person && person.href && person.name
  ) || null;
  const bridgeNeighborName = bridgeNeighbor ? String(bridgeNeighbor.name) : '';
  const bridgeNeighborFirstName = bridgeNeighborName ? bridgeNeighborName.split(' ')[0] : '';

  let bridgeLine = '';
  if (bridgeNeighbor) {
    if (continuationType === 'places') {
      bridgeLine = `Many of these places are shared with ${bridgeNeighborFirstName}. If you'd like, come meet ${bridgeNeighborFirstName} next.`;
    } else if (continuationType === 'stories') {
      bridgeLine = `${firstName}'s adventures often begin with ${bridgeNeighborFirstName} nearby. You might enjoy spending a little time with ${bridgeNeighborFirstName}, too.`;
    } else if (continuationType === 'relationships') {
      bridgeLine = `Relationships become friendships in Hawkins Hollow. Here's someone ${firstName} sees often.`;
    } else {
      bridgeLine = `If you'd like to keep walking, ${bridgeNeighborFirstName} can show you another gentle corner of the neighborhood.`;
    }
  }

  const bridgeSection = bridgeNeighbor
    ? `<section class="content-card" aria-labelledby="continuation-bridge">
      <h2 id="continuation-bridge">Keep the walk going</h2>
      <p>${bridgeLine}</p>
      <p><a class="button" href="${bridgeNeighbor.href}">Continue with ${bridgeNeighborFirstName}</a></p>
    </section>`
    : '';

  return renderLayout(
    pageTitle,
    pageDescription,
    `<section class="content-card" aria-labelledby="continuation-arrival">
      <h1 id="continuation-arrival">${sectionHeading}</h1>
      <p>${introLine}</p>
      <p>You are still in ${firstName}'s part of Hawkins Hollow.</p>
      <p><strong>This visit should feel:</strong> ${experience.visitorFeeling}</p>
      <p>
        <a class="button" href="${character.slug}.html">Return to ${firstName}'s page</a>
        <a class="button" href="../characters.html">Meet more friends</a>
      </p>
    </section>

    <section class="content-card" aria-labelledby="continuation-list">
      <h2 id="continuation-list">More to explore with ${firstName}</h2>
      ${contentHtml}
    </section>

    ${bridgeSection}

    <section class="content-card" aria-labelledby="continuation-next">
      <h2 id="continuation-next">Where would you like to wander next?</h2>
      <p>${profile.nextLine}</p>
      <p>
        <a class="button" href="../books.html">Browse books</a>
        <a class="button" href="../map.html">Visit a place</a>
        <a class="button" href="../community.html">Join the community</a>
      </p>
    </section>`,
    site,
    nav,
    `${site.domain}/characters/${character.slug}-${continuationType}.html`,
    config,
    banner,
    '../',
    robots,
    {},
    'body'
  );
}

function getCharacterContinuationSearchPresentation(characterName, continuationType) {
  const presentations = {
    stories: {
      title: `Stories with ${characterName}`,
      summary: `Settle in with ${characterName} and discover more stories from this part of Hawkins Hollow.`
    },
    places: {
      title: `Walk with ${characterName}`,
      summary: `Come walk with ${characterName} and visit places that help tell this neighbor's story.`
    },
    people: {
      title: `Friends of ${characterName}`,
      summary: `Spend a little more time with ${characterName} by meeting neighbors from this shared corner of Hawkins Hollow.`
    },
    relationships: {
      title: `Connections around ${characterName}`,
      summary: `Shared relationship moments that help connect ${characterName}'s neighborhood.`
    }
  };
  const presentation = presentations[continuationType];
  if (!presentation) throw new Error(`Unknown Character continuation: ${continuationType}`);
  return presentation;
}

function createCharacterContinuationSearchRecord(experience, continuationType, route) {
  const collection = CONTINUATION_COLLECTIONS[continuationType];
  const searchableItemFields = {
    stories: ['title', 'series', 'description'],
    places: ['name', 'kind', 'blurb'],
    people: ['name', 'relationshipTag', 'blurb'],
    relationships: ['name', 'relationshipTag', 'blurb']
  }[continuationType];
  if (!collection) throw new Error(`Unknown Character continuation: ${continuationType}`);
  if (!searchableItemFields) throw new Error(`Unknown Character continuation: ${continuationType}`);
  const items = experience[collection];
  if (!Array.isArray(items)) throw new Error(`Missing current-build Character collection: ${collection}`);
  if (!items.length) return null;

  const character = experience.character;
  const characterName = String(character.name || character.slug || 'This friend').trim();
  const presentation = getCharacterContinuationSearchPresentation(characterName, continuationType);
  const itemKeywords = items.flatMap((item) => {
    if (typeof item === 'string') return [item];
    if (!item || typeof item !== 'object') return [];
    return searchableItemFields
      .map((field) => item[field])
      .filter((value) => typeof value === 'string' && value.trim());
  });

  return {
    type: 'character-continuation',
    id: route.replace(/\.html$/, ''),
    title: presentation.title,
    series: 'Character Connections',
    href: route.split(path.sep).join('/'),
    summary: presentation.summary,
    keywords: Array.from(new Set([
      characterName,
      presentation.title,
      continuationType,
      ...itemKeywords
    ]))
  };
}

function getStorybookCardInvitation(book) {
  const title = String(book && book.title ? book.title : '').trim();
  const invitationByTitle = {
    'Spencer’s First Friend': 'Meet Spencer and discover how a small friendship can begin.',
    'The Sharing Acorn': 'Follow a simple gift and the kindness it inspires.',
    "Alice's Underground Party": 'Step into a moonlit gathering and a merry little adventure.',
    'When Callen Said Sorry': 'Watch a hard moment soften into a thoughtful apology.'
  };

  return invitationByTitle[title] || getBookSpecificInvitation(book, { mode: 'card' });
}

function getStableTextIndex(value, length) {
  const text = String(value || 'book').trim();
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) - hash) + text.charCodeAt(i);
    hash |= 0;
  }
  if (!Number.isFinite(length) || length <= 0) {
    return 0;
  }
  return Math.abs(hash) % length;
}

function getSeriesVoice(seriesSlug) {
  const voices = {
    storybooks: {
      moment: 'gentle shared reading moment',
      purpose: 'invites families to read aloud, talk together, and notice everyday kindness'
    },
    'first-readers': {
      moment: 'confidence-building first-reader adventure',
      purpose: 'helps early readers practice steadily while still feeling supported'
    },
    'second-readers': {
      moment: 'longer independent reading journey',
      purpose: 'gives growing readers more depth while keeping the world warm and accessible'
    },
    'basic-training': {
      moment: 'practical life-skill story',
      purpose: 'turns everyday routines into approachable steps that children can try'
    },
    'growing-together': {
      moment: 'relationship-centered family story',
      purpose: 'encourages belonging, cooperation, and care through shared moments'
    },
    'bedtime-library': {
      moment: 'calming bedtime story',
      purpose: 'helps children settle, feel safe, and end the day with reassurance'
    },
    'tender-times': {
      moment: 'comfort-focused story for hard days',
      purpose: 'offers gentle language for feelings and strengthens connection at home'
    },
    'holiday-story-poems': {
      moment: 'seasonal family poem-story',
      purpose: 'connects celebrations to gratitude, memory, and togetherness'
    },
    'hero-play-poems': {
      moment: 'history-centered story poem',
      purpose: 'honors one accurate, age-appropriate defining moment with history kept primary'
    }
  };

  return voices[String(seriesSlug || '').toLowerCase()] || {
    moment: 'welcoming Hawkins Hollow story',
    purpose: 'opens a clear path into the people, places, and values of the neighborhood'
  };
}

function resolveSeriesSlug(book) {
  const explicitSlug = String(book && book.seriesSlug || '').trim().toLowerCase();
  if (explicitSlug) {
    return explicitSlug;
  }

  const seriesCode = String(book && book.seriesCode || '').trim().toUpperCase();
  const seriesCodeMap = {
    A: 'storybooks',
    B: 'first-readers',
    C: 'second-readers',
    D: 'basic-training',
    E: 'growing-together',
    F: 'bedtime-library',
    G: 'tender-times',
    H: 'holiday-story-poems',
    I: 'hero-play-poems'
  };
  if (seriesCodeMap[seriesCode]) {
    return seriesCodeMap[seriesCode];
  }

  const seriesLabel = String(book && book.series || '').toLowerCase();
  if (seriesLabel.includes('storybook')) return 'storybooks';
  if (seriesLabel.includes('first reader')) return 'first-readers';
  if (seriesLabel.includes('second reader')) return 'second-readers';
  if (seriesLabel.includes('basic training')) return 'basic-training';
  if (seriesLabel.includes('growing together')) return 'growing-together';
  if (seriesLabel.includes('bedtime')) return 'bedtime-library';
  if (seriesLabel.includes('tender')) return 'tender-times';
  if (seriesLabel.includes('holiday')) return 'holiday-story-poems';
  if (seriesLabel.includes('hero')) return 'hero-play-poems';
  return '';
}

function getBookSpecificInvitation(book, options = {}) {
  const title = String(book && (book.title || getCanonicalBookId(book)) || 'This story').trim();
  const existingDescription = String(book && book.description || '').trim();
  if (existingDescription) {
    return existingDescription;
  }

  const resolvedSeriesSlug = resolveSeriesSlug(book);
  const voice = getSeriesVoice(resolvedSeriesSlug);
  const key = `${String(book && book.slug || '')}|${title}|${resolvedSeriesSlug}`;
  const openerOptions = [
    `${title} offers a ${voice.moment} in Hawkins Hollow.`,
    `In ${title}, readers step into a ${voice.moment} shaped by the heart of Hawkins Hollow.`,
    `${title} welcomes readers with a ${voice.moment} that feels warm, familiar, and close to home.`
  ];
  const closerOptions = [
    `It ${voice.purpose}.`,
    `This story ${voice.purpose}.`,
    `Along the way, it ${voice.purpose}.`
  ];

  const opener = openerOptions[getStableTextIndex(`${key}|opener`, openerOptions.length)];
  const closer = closerOptions[getStableTextIndex(`${key}|closer`, closerOptions.length)];
  const full = `${opener} ${closer}`;

  return options.mode === 'detail'
    ? full
    : full;
}

function getBookDetailBody(book) {
  const title = String(book && (book.title || getCanonicalBookId(book)) || 'this story').trim();
  const options = [
    `Read ${title} with someone you love, then continue by meeting a character or visiting a place connected to the story.`,
    `${title} works best when readers pause, notice small moments, and carry the story into conversation afterward.`,
    `After ${title}, families can keep exploring Hawkins Hollow through related friends, places, and companion activities.`
  ];
  return options[getStableTextIndex(`${String(book && book.slug || title)}|detail-body`, options.length)];
}

function isGenericStoryPlaceholder(text) {
  const value = String(text || '').trim().toLowerCase();
  if (!value) {
    return true;
  }

  const genericPhrases = [
    'a gentle story waiting to be read.',
    'a gentle storybook about discovering how even the smallest friendship can change a day.',
    'this story invites a child and a caring grown-up to settle in together and begin.',
    'a story invitation for '
  ];

  return genericPhrases.some((phrase) => value.includes(phrase));
}

const CANONICAL_STORY_FEELINGS = [
  'Lonely',
  'Nervous',
  'Curious',
  'Happy',
  'Frustrated',
  'Hopeful',
  'Proud',
  'Sad',
  'Confused',
  'Brave'
];

const CANONICAL_STORY_THEMES = [
  'Friendship',
  'Honesty',
  'Kindness',
  'Sharing',
  'Patience',
  'Courage',
  'Forgiveness',
  'Gratitude',
  'Belonging',
  'Listening'
];

const STORY_FEELING_ALIASES = {
  unsure: 'Confused',
  welcomed: 'Happy',
  joyful: 'Happy',
  worried: 'Nervous',
  regretful: 'Sad',
  relieved: 'Hopeful',
  excited: 'Happy',
  connected: 'Happy',
  calm: 'Hopeful',
  steady: 'Brave',
  loved: 'Happy',
  comforted: 'Hopeful'
};

const STORY_THEME_ALIASES = {
  inclusion: 'Belonging',
  repair: 'Forgiveness',
  perseverance: 'Courage',
  remembrance: 'Gratitude',
  family: 'Kindness',
  hope: 'Courage'
};

const STORY_FEELING_DISPLAY = {
  Lonely: 'Feeling left out',
  Nervous: 'Feeling nervous',
  Curious: 'Feeling curious',
  Happy: 'Feeling happy',
  Frustrated: 'Feeling frustrated',
  Hopeful: 'Feeling hopeful',
  Proud: 'Feeling proud',
  Sad: 'Feeling sad',
  Confused: 'Feeling unsure',
  Brave: 'Feeling brave'
};

function normalizeStoryGuidanceValue(value, type) {
  const label = String(value || '').trim();
  if (!label) {
    return '';
  }

  const rawKey = label.toLowerCase();
  const aliasMap = type === 'feelings' ? STORY_FEELING_ALIASES : STORY_THEME_ALIASES;
  const canonicalList = type === 'feelings' ? CANONICAL_STORY_FEELINGS : CANONICAL_STORY_THEMES;
  const canonicalValue = aliasMap[rawKey] || label;
  return canonicalList.includes(canonicalValue) ? canonicalValue : '';
}

function normalizeStoryGuidanceList(values, type) {
  if (!Array.isArray(values)) {
    return [];
  }

  const cleaned = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = normalizeStoryGuidanceValue(value, type);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) {
      continue;
    }
    seen.add(key);
    cleaned.push(normalized);
  }
  return cleaned;
}

function getStoryGuidance(book) {
  return {
    feelings: normalizeStoryGuidanceList(book && book.feelings, 'feelings'),
    themes: normalizeStoryGuidanceList(book && book.themes, 'themes')
  };
}

function getStoryGuidanceLine(book, maxItems) {
  const guidance = getStoryGuidance(book);
  const limit = Number.isFinite(maxItems) ? maxItems : 3;
  const combined = [...guidance.feelings, ...guidance.themes].slice(0, limit);
  return combined.length > 0 ? combined.join(' &bull; ') : '';
}

function renderStoryGuidanceBlock(book) {
  const guidance = getStoryGuidance(book);
  const hasFeelings = guidance.feelings.length > 0;
  const hasThemes = guidance.themes.length > 0;

  if (!hasFeelings && !hasThemes) {
    return '';
  }

  const feelingsBlock = hasFeelings
    ? `<div class="story-guidance-group">
      <h3>Feelings you may recognize</h3>
      <p>${guidance.feelings.map((feeling) => STORY_FEELING_DISPLAY[feeling] || feeling).join(' &bull; ')}</p>
    </div>`
    : '';

  const themesBlock = hasThemes
    ? `<div class="story-guidance-group">
      <h3>Themes you'll find here</h3>
      <p>${guidance.themes.join(' &bull; ')}</p>
    </div>`
    : '';

  return `<section class="story-guidance" aria-label="This story gently explores">
    <p class="story-guidance-heading">This story gently explores</p>
    ${feelingsBlock}
    ${themesBlock}
  </section>`;
}

function getSeriesEditorial(series) {
  const editorial = series && series.editorial ? series.editorial : {};
  const rawDisplayOrder = String(editorial && editorial.displayOrder ? editorial.displayOrder : 'rotating').toLowerCase();
  const displayOrder = rawDisplayOrder === 'rotating' ? 'rotating' : 'rotating';
  const rawRotationFrequency = String(editorial && editorial.rotationFrequency ? editorial.rotationFrequency : 'daily').toLowerCase();
  const rotationFrequency = rawRotationFrequency === 'weekly' ? 'weekly' : 'daily';

  return {
    welcomeHeading: editorial && editorial.welcomeHeading ? editorial.welcomeHeading : 'A Good Place to Begin',
    welcomeText: editorial && editorial.welcomeText ? editorial.welcomeText : 'Choose a story that feels right for today and begin at your own pace.',
    audienceText: editorial && editorial.audienceText ? editorial.audienceText : 'Families and readers looking for a welcoming place to begin.',
    experienceText: editorial && editorial.experienceText ? editorial.experienceText : 'Stories designed to be shared, remembered, and revisited.',
    invitationLabel: editorial && editorial.invitationLabel ? editorial.invitationLabel : `Explore ${series && series.title ? series.title : 'this collection'}`,
    displayOrder,
    rotationFrequency
  };
}

function getSeriesPresentationAuthority(series) {
  const authority = series && series.presentationAuthority ? series.presentationAuthority : {};
  const editorial = getSeriesEditorial(series);
  const seriesVoice = getSeriesVoice(series && series.slug);
  const title = series && series.title ? series.title : 'this collection';

  return {
    lead: authority.shortDescription || authority.oneLineDescriptor || series.description || `Welcome to ${title}, where each story opens a gentle path into Hawkins Hollow.`,
    descriptor: authority.oneLineDescriptor || `This collection is built as a ${seriesVoice.moment} that ${seriesVoice.purpose}.`,
    audience: authority.audience || editorial.audienceText,
    promise: authority.promise || editorial.experienceText,
    metaDescription: authority.shortDescription || authority.oneLineDescriptor || series.description || `Welcome to ${title} in Hawkins Hollow.`
  };
}

function getSeriesPageHref(seriesSlug) {
  return String(seriesSlug || '').toLowerCase() === 'storybooks'
    ? 'storybook-shelf.html'
    : `${seriesSlug}.html`;
}

function getBooksForSeries(series, booksData, canonicalBookRouteRegistry) {
  const seriesSlug = series && series.slug ? series.slug : 'storybooks';

  return getPublishedRoutableBooks((booksData.books || [])
    .filter((book) => book.seriesSlug === seriesSlug), canonicalBookRouteRegistry)
    .sort((a, b) => {
      const aOrder = Number.isFinite(a && a.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
      const bOrder = Number.isFinite(b && b.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return String(a && a.title ? a.title : '').localeCompare(String(b && b.title ? b.title : ''));
    });
}

function buildSeriesPreviewCards(booksData, series, amazonLookup, canonicalBookRouteRegistry) {
  const seriesBooks = getBooksForSeries(series, booksData, canonicalBookRouteRegistry);

  if (!seriesBooks.length) {
    return `<article class="book-card"><h3>More stories are on the way</h3><p class="placeholder">New stories in this collection will appear here as the shelf grows.</p></article>`;
  }

  const { welcomeHeading, welcomeText, displayOrder, rotationFrequency } = getSeriesEditorial(series);
  const presentation = getSeriesPresentationAuthority(series);
  const previewHeading = String(series && series.slug || '').toLowerCase() === 'hero-play-poems'
    ? series.title
    : welcomeHeading;
  const previewText = String(series && series.slug || '').toLowerCase() === 'hero-play-poems'
    ? presentation.descriptor
    : welcomeText;
  const cardsMarkup = `<div class="storybook-list" aria-label="Series story recommendations" data-display-order="${displayOrder}" data-rotation-frequency="${rotationFrequency}" data-series-slug="${series && series.slug ? series.slug : ''}">
        ${seriesBooks
          .map(
            (book) => {
              const detailHref = getCanonicalBookRoute(book, canonicalBookRouteRegistry);
              const amazon = getAmazonRecordForBook(book, amazonLookup);
              const amazonHref = book.publicAvailability?.print && amazon && (amazon.url || (amazon.links && (amazon.links.paperback || amazon.links.kindle || amazon.links.hardcover)))
                ? (amazon.url || amazon.links.paperback || amazon.links.kindle || amazon.links.hardcover)
                : '';
              return `<article class="book-card storybook-card" data-book-availability="${book.publicAvailability?.state || 'neither'}">
              <div class="storybook-card-media">
                <img src="${toOutputAssetPath(book.coverImage)}" alt="${imageAlt('cover', book.title)}" loading="lazy" />
              </div>
              <div class="storybook-card-copy">
                <h3 class="story-card-title">${book.title}</h3>
                ${book.publicAvailability ? renderAvailability(book.publicAvailability,true) : ''}
                <p class="story-card-invitation">${getStorybookCardInvitation(book)}</p>
                ${getStoryGuidanceLine(book, 3) ? `<p class="story-metadata-line">${getStoryGuidanceLine(book, 3)}</p>` : ''}
                <div class="story-card-actions">
                  ${amazonHref ? `<a class="button" href="${amazonHref}" target="_blank" rel="noopener noreferrer">View on Amazon</a>` : ''}
                  ${book.publicAvailability?.subscription ? `<a class="button" href="${escapeHtml(book.publicAvailability.readerUrl)}">Read in the library</a>` : ''}
                  <a class="button" href="${detailHref}">About this story and resources</a>
                </div>
              </div>
            </article>`;
            }
          )
          .join('')}
      </div>`;

  return `<div class="storybook-editorial">
    <p class="eyebrow">${previewHeading}</p>
    <p class="story-card-invitation story-card-welcome">${previewText}</p>
    </div>
    ${cardsMarkup}`;
}

function renderSeriesPage(page, site, nav, seriesData, booksData, config, banner, amazonLookup, canonicalBookRouteRegistry) {
  const series = seriesData.series.find((entry) => entry.slug === page.seriesSlug);
  const editorial = getSeriesEditorial(series);
  const seriesVoice = getSeriesVoice(series && series.slug);
  const collectionHeadingId = `${page.slug}-collection`;
  const audienceHeadingId = `${page.slug}-audience`;
  const shelfHeadingId = `${page.slug}-shelf`;
  const continueHeadingId = `${page.slug}-continue`;
  const presentation = getSeriesPresentationAuthority(series);
  const openingLead = presentation.lead;
  const openingBody = presentation.descriptor;
  const metaDescription = String(series && series.slug || '').toLowerCase() === 'storybooks'
    ? `${page.title}: ${presentation.metaDescription}`
    : presentation.metaDescription;
  const audienceSupport = `If you are unsure where to begin, choose one story that fits today and let the next step unfold naturally.`;

  return renderLayout(
    series.title,
    metaDescription,
    `<section class="content-card" aria-labelledby="${collectionHeadingId}">
      <h2 id="${collectionHeadingId}">${series.title}</h2>
      <p>${openingLead}</p>
      <p>${openingBody}</p>
    </section>

    <section class="content-card" aria-labelledby="${audienceHeadingId}">
      <h2 id="${audienceHeadingId}">Who This Series Is For</h2>
      <p><strong>Who it is for:</strong> ${presentation.audience}</p>
      <p><strong>Experience:</strong> ${presentation.promise}</p>
      <p>${audienceSupport}</p>
    </section>

    <section class="content-card" aria-labelledby="${shelfHeadingId}">
      <h2 id="${shelfHeadingId}">Choose a Story</h2>
      <p>These stories can be read in any order. Begin with the one that feels right today.</p>
      ${renderFilters()}
      <div class="storybook-shelf" aria-label="${series.title} stories to read in any order">
        ${buildSeriesPreviewCards(booksData, series, amazonLookup, canonicalBookRouteRegistry)}
      </div>
      <script>
        (function () {
          function hashString(value) {
            var hash = 0;
            for (var i = 0; i < value.length; i += 1) {
              hash = ((hash << 5) - hash) + value.charCodeAt(i);
              hash |= 0;
            }
            return Math.abs(hash);
          }

          function getIsoWeek(date) {
            var d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
            var day = d.getUTCDay() || 7;
            d.setUTCDate(d.getUTCDate() + 4 - day);
            var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
            return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
          }

          function getRotationBucket(frequency) {
            var now = new Date();
            if (frequency === 'weekly') {
              return now.getUTCFullYear() + '-W' + String(getIsoWeek(now)).padStart(2, '0');
            }
            return now.getUTCFullYear()
              + '-' + String(now.getUTCMonth() + 1).padStart(2, '0')
              + '-' + String(now.getUTCDate()).padStart(2, '0');
          }

          var list = document.querySelector('.storybook-list[data-display-order]');
          if (!list) {
            return;
          }

          var displayOrder = String(list.getAttribute('data-display-order') || '').toLowerCase();
          if (displayOrder !== 'rotating') {
            return;
          }

          var cards = Array.prototype.slice.call(list.querySelectorAll('.storybook-card'));
          if (cards.length < 2) {
            return;
          }

          var seriesSlug = String(list.getAttribute('data-series-slug') || 'series');
          var rotationFrequency = String(list.getAttribute('data-rotation-frequency') || 'daily').toLowerCase();
          var bucket = getRotationBucket(rotationFrequency === 'weekly' ? 'weekly' : 'daily');
          var startIndex = hashString(seriesSlug + '|' + bucket) % cards.length;
          var rotatedCards = cards.slice(startIndex).concat(cards.slice(0, startIndex));
          rotatedCards.forEach(function (card) {
            list.appendChild(card);
          });
        })();
      </script>
    </section>

    <section class="content-card" aria-labelledby="${continueHeadingId}">
      <h2 id="${continueHeadingId}">Keep Exploring</h2>
      <p>After one story, meet a character, visit a place, or choose another shelf in Hawkins Hollow.</p>
      <p>
        <a class="button" href="characters.html">Meet the characters</a>
        <a class="button" href="map.html">Visit the map</a>
        <a class="button" href="books.html">Browse all series</a>
      </p>
    </section>`,
    site,
    nav,
    `${site.domain}/${page.slug}.html`,
    config,
    banner
  );
}

function buildRelatedStorybookCards(booksData, currentBookSlug) {
  const relatedBooks = (booksData.books || [])
    .filter((book) => book.seriesSlug === 'storybooks' && book.slug !== currentBookSlug)
    .slice(0, 3);

  if (!relatedBooks.length) {
    return '<p class="placeholder">More stories will appear here as the shelf grows.</p>';
  }

  return relatedBooks
    .map(
      (book) => `<article class="book-card">
        <img src="${toOutputAssetPath(book.coverImage)}" alt="${imageAlt('cover', book.title)}" loading="lazy" />
        <h3>${book.title}</h3>
        <p>${getBookSpecificInvitation(book, { mode: 'card' })}</p>
        <a class="button" href="${book.slug}.html">About this story and resources</a>
      </article>`
    )
    .join('');
}

function resolveStoryCharactersForBook(book, characterByCanonicalId = new Map()) {
  const declaredCharacterIds = Array.isArray(book && book.characters) ? book.characters : [];
  const hasDeclaredCharacterAuthority = declaredCharacterIds
    .map((value) => String(value || '').trim())
    .some((value) => value.length > 0);
  const resolvedCharacters = declaredCharacterIds
    .map((characterId) => {
      const normalizedId = String(characterId || '').trim();
      if (!normalizedId) {
        return null;
      }
      const directMatch = characterByCanonicalId.get(normalizedId.toUpperCase());
      if (directMatch) {
        return directMatch;
      }
      return Array.from(characterByCanonicalId.values()).find((character) => {
        return String(character.slug || '').toLowerCase() === normalizedId.toLowerCase()
          || String(character.name || '').toLowerCase() === normalizedId.toLowerCase();
      }) || null;
    })
    .filter((character) => Boolean(character));

  const uniqueResolvedCharacters = resolvedCharacters.filter((character, index, list) => {
    const key = String(character.identity && character.identity.canonicalId || character.slug || character.name || '').toUpperCase();
    return list.findIndex((entry) => String(entry.identity && entry.identity.canonicalId || entry.slug || entry.name || '').toUpperCase() === key) === index;
  });

  if (hasDeclaredCharacterAuthority) {
    return uniqueResolvedCharacters;
  }

  const storyMasterCharacters = resolveStoryMasterCharactersForBook(book, characterByCanonicalId);
  return storyMasterCharacters;
}

function renderStoryCharactersPage(book, storyCharacters, routes, site, nav, config) {
  const bookTitle = getBookPublicTitle(book) || getCanonicalBookId(book);
  const routeTitle = String(routes.bookTitle || bookTitle);
  const bookHref = String(routes.detailHref || '').replace(/^books\//, '');
  const castNames = storyCharacters.map((character) => String(character.name || '').trim()).filter(Boolean);
  const metaDescription = castNames.length > 0
    ? `Meet ${castNames.join(', ')} in ${routeTitle}. Follow their character pages and return to the book.`
    : `Meet the characters in ${routeTitle}. Follow their character pages and return to the book.`;
  const characterCards = storyCharacters.map((character) => `<a class="character-card" href="../characters/${character.slug}.html" aria-label="Meet ${character.name}">
        <div class="character-card-media">
          <img class="character-hero-thumb" src="../${String(character.heroImage || '').replace(/^\//, '')}" alt="${imageAlt('portrait', character.name, character.heroImage)}" width="320" height="320" loading="lazy" />
        </div>
        <div class="character-card-copy">
          <h3>${character.name}</h3>
          <p>${character.description || ''}</p>
        </div>
      </a>`).join('');

  return renderLayout(
    `${bookTitle} Characters`,
    metaDescription,
    `<section class="content-card" aria-labelledby="story-characters-heading">
      <h2 id="story-characters-heading">Characters you will meet in this story</h2>
      <p>These are the specific friends listed for this book in the story master.</p>
      <div class="character-grid">${characterCards}</div>
      <p><a class="button" href="${bookHref}">Return to the book</a></p>
    </section>`,
    site,
    nav,
    `${site.domain}/${routes.charactersHref}`,
    config,
    null,
    '../',
    '',
    { title: `${routeTitle} Characters` }
  );
}

function renderBookDetailPage(page, site, nav, booksData, config, banner) {
  const book = booksData.books.find((entry) => entry.slug === page.bookSlug);
  const canonicalId = getCanonicalBookId(book);
  const publicTitle = getBookPublicTitle(book) || canonicalId;
  const isStorybook = book && book.seriesSlug === 'storybooks';
  const seriesLabel = isStorybook ? 'Storybook' : 'Book';
  const relatedCards = buildRelatedStorybookCards(booksData, book.slug);
  const storyGuidanceBlock = renderStoryGuidanceBlock(book);
  const storyCharacters = Array.isArray(book && book.characters) ? book.characters : [];
  const storyEnvironments = Array.isArray(book && book.environments) ? book.environments : [];
  const characterAnchor = storyCharacters.length > 0
    ? `<a class="button" href="characters/${String(storyCharacters[0]).toLowerCase() === 'hh-chr-0002' ? 'spencer-field-mouse.html' : 'characters.html'}">Meet the character</a>`
    : '';
  const environmentAnchor = storyEnvironments.length > 0
    ? `<a class="button" href="${storyEnvironments[0] === 'ENV-0028' ? 'entities/environment/env-0028-story-stump.html' : 'map.html'}">Visit the place</a>`
    : '';
  const primaryContinuation = characterAnchor || environmentAnchor
    ? `<p><strong>Continue with:</strong> ${characterAnchor && environmentAnchor ? `${characterAnchor} ${environmentAnchor}` : characterAnchor || environmentAnchor}</p>`
    : '';

  return renderLayout(
    publicTitle,
    canonicalId,
    `<section class="content-card">
      <p class="eyebrow">${seriesLabel}</p>
      <h2>${publicTitle}</h2>
      <img src="${toOutputAssetPath(book.coverImage)}" alt="${imageAlt('cover', publicTitle)}" />
      <p>${getBookSpecificInvitation(book, { mode: 'detail' })}</p>
      ${storyGuidanceBlock}
      <p><strong>Series:</strong> ${book.seriesSlug || 'Hawkins Hollow'}</p>
      <p>
        ${isStorybook ? '<a class="button" href="storybook-shelf.html">Return to the Storybook Shelf</a>' : '<a class="button" href="books.html">Back to books</a>'}
        <a class="button" href="books.html">Browse the wider library</a>
      </p>
    </section>

    <section class="content-card" aria-labelledby="story-next-step">
      <h2 id="story-next-step">Choose your next step</h2>
      <p>${isStorybook ? 'A story like this often leads naturally to one of the people or places that made it feel real.' : 'Continue exploring the wider Hawkins Hollow library.'}</p>
      ${primaryContinuation}
      <p>
        <a class="button" href="${isStorybook ? 'storybook-shelf.html' : 'books.html'}">${isStorybook ? 'Return to the Storybook Shelf' : 'View the books page'}</a>
        <a class="button" href="books.html">Browse more stories</a>
      </p>
    </section>

    ${isStorybook ? `<section class="content-card" aria-labelledby="more-storybooks">
      <h2 id="more-storybooks">More stories in this world</h2>
      <div class="card-grid">${relatedCards}</div>
    </section>` : ''}`,
    site,
    nav,
    `${site.domain}/${page.slug}.html`,
    config,
    banner
  );
}

function getCompanionResourceRegistryResources(companionResourceRegistry) {
  return Array.isArray(companionResourceRegistry && companionResourceRegistry.resources)
    ? companionResourceRegistry.resources
    : [];
}

function getCompanionResourceAnchor(resource, index) {
  const base = toSlug((resource && (resource.publicName || resource.title || resource.resourceId)) || `resource-${index + 1}`);
  return base || `resource-${index + 1}`;
}

function getCompanionResourcesForBook(book, companionResourceRegistry) {
  const resources = getCompanionResourceRegistryResources(companionResourceRegistry);
  const storyId = String(getCanonicalBookId(book) || '').toUpperCase();
  const storyTitle = String(getBookPublicTitle(book) || '').toLowerCase();

  return resources.filter((resource) => {
    const structural = resource && resource.structural ? resource.structural : {};
    const world = resource && resource.world ? resource.world : {};
    const resourceStoryId = String(structural.storyId || '').toUpperCase();
    const resourceStoryTitle = String(structural.storyTitle || '').toLowerCase();
    const relatedStories = Array.isArray(world.relatedStories)
      ? world.relatedStories.map((value) => String(value || '').toUpperCase())
      : [];
    const relatedBooks = Array.isArray(world.relatedBooks)
      ? world.relatedBooks.map((value) => String(value || '').toLowerCase())
      : [];

    return resourceStoryId === storyId
      || relatedStories.includes(storyId)
      || resourceStoryTitle === storyTitle
      || relatedBooks.includes(storyTitle);
  });
}

function renderCompanionResourceStoryCard(resource, index, pageHref, bookHref) {
  const audience = getCompanionResourceAudience(resource);
  const resourceTitle = resource && resource.publicName ? resource.publicName : (resource && resource.title ? resource.title : 'Companion resource');
  const summary = (resource && resource.summary) || 'A warm companion resource that extends the story into daily life.';
  const headline = getCompanionResourceVisitorHeadline(resource);
  const intro = getCompanionResourceVisitorIntro(resource);
  const anchor = getCompanionResourceAnchor(resource, index);

  return `<article class="start-here-item companion-resource-card" id="${escapeHtml(anchor)}">
    <p class="eyebrow">${escapeHtml(audience)}</p>
    <h3>${escapeHtml(resourceTitle)}</h3>
    <p><strong>${escapeHtml(headline)}</strong></p>
    <p>${escapeHtml(summary)}</p>
    <p>${escapeHtml(intro)}</p>
    <p>
      <a class="button" href="${escapeHtml(pageHref)}">Open this resource</a>
      <a class="button" href="${escapeHtml(bookHref)}">Return to the book</a>
    </p>
  </article>`;
}

function renderBookCompanionResourcesSection(book, companionResourceRegistry) {
  const resources = getCompanionResourcesForBook(book, companionResourceRegistry);
  const hasResources = resources.length > 0;
  const resourcesHref = getBookCompanionResourcesHref(book, hasResources);
  const resourceCountText = hasResources
    ? `${resources.length} companion resource${resources.length === 1 ? '' : 's'} are available for this story.`
    : 'No companion resources are published for this story yet.';
  const actionsMarkup = hasResources
    ? `<p>
      <a class="button" href="${escapeHtml(resourcesHref)}">Companion Resources</a>
      <a class="button" href="../resources.html">Browse all resources</a>
    </p>`
    : '';

  return `<section class="content-card" aria-labelledby="companion-pack-resources">
    <h2 id="companion-pack-resources">Companion Resources</h2>
    <p>${escapeHtml(resourceCountText)}</p>
    <p>Open the main Resources catalog to see the available materials, filtered to this story when resources exist.</p>
    ${actionsMarkup}
  </section>`;
}

function getCompanionResourceAudience(resource) {
  return String((resource && resource.structural && resource.structural.primaryAudience) || resource.primaryAudience || 'Shared');
}

function getCompanionResourceStatus(resource) {
  return String((resource && resource.structural && resource.structural.status) || resource.status || 'Draft');
}

function getCompanionResourceSecondaryAudiences(resource) {
  const secondary = (resource && resource.structural && resource.structural.secondaryAudiences) || resource.secondaryAudiences || [];
  return Array.isArray(secondary) ? secondary.filter(Boolean) : [];
}

function getCompanionResourceWorldSummary(resource) {
  const world = resource && resource.world ? resource.world : {};
  const summaryParts = [];
  const addPart = (label, values) => {
    if (!Array.isArray(values) || values.length === 0) {
      return;
    }

    summaryParts.push(`${label}: ${values.join(', ')}`);
  };

  addPart('Characters', world.characters);
  addPart('Places', world.places);
  addPart('Objects', world.objects);
  addPart('Related books', world.relatedBooks);

  return summaryParts;
}

function getCompanionResourceVisitorIntro(resource) {
  const audience = getCompanionResourceAudience(resource);

  if (audience === 'Child') {
    return 'Made for hands-on reading, noticing, and a little bit of play.';
  }

  if (audience === 'Parent/Family') {
    return 'Made for reading together, gentle prompts, and calm conversation.';
  }

  if (audience === 'Educator/Librarian') {
    return 'Made for planning, shared reading, and group-friendly support.';
  }

  return 'Made to help the story continue in a warm, practical way.';
}

function getCompanionResourceVisitorHeadline(resource) {
  const publicName = resource && resource.publicName ? resource.publicName : 'Companion resource';
  const audience = getCompanionResourceAudience(resource);

  if (publicName && /reading support/i.test(publicName)) {
    return 'Reading together builds confidence one page at a time.';
  }

  if (publicName && /family discussion guide/i.test(publicName)) {
    return 'A calm guide for the conversation that comes after the story.';
  }

  if (publicName && /educator notes/i.test(publicName)) {
    return 'A planning note for adults preparing to share the story with a group.';
  }

  if (audience === 'Child') {
    return 'A small activity that helps the story live on in a child’s hands.';
  }

  if (audience === 'Parent/Family') {
    return 'A gentle way to keep reading time connected to daily life.';
  }

  if (audience === 'Educator/Librarian') {
    return 'A practical support page for sharing the story with a group.';
  }

  return publicName;
}

let companionResourcePublishedUrlIndexCache = null;
const DEFAULT_LIBRARY_BASE_URL = 'https://library.hawkinshollowbooks.com';

function getConfiguredLibraryBaseUrl() {
  const envBase = String(process.env.LIBRARY_BASE_URL || '').trim();
  if (envBase) {
    return envBase.replace(/\/+$/, '');
  }

  const configPath = path.join(root, 'data', 'site-config.json');
  if (!fs.existsSync(configPath)) {
    return '';
  }

  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const configured = String((config && (config.libraryBaseUrl || config.resourceLibraryBaseUrl)) || '').trim();
    return configured ? configured.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

function normalizeCompanionResourceSourcePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
    .toLowerCase();
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function getCompanionResourcePublishedUrlIndex() {
  if (companionResourcePublishedUrlIndexCache) {
    return companionResourcePublishedUrlIndexCache;
  }

  const bySourcePath = new Map();
  let baseUrl = DEFAULT_LIBRARY_BASE_URL;
  let mappingConfig = null;
  let baseUrlSource = 'default';
  const manifestPath = path.join(root, 'generated', 'manifest', 'manifest.json');
  const mappingPath = path.join(root, 'data', 'library-publish-mapping.json');

  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const manifestBase = String((manifest && manifest.library && manifest.library.baseUrl) || '').trim();
      if (manifestBase) {
        baseUrl = manifestBase.replace(/\/+$/, '');
        baseUrlSource = 'manifest';
      }
      const records = Array.isArray(manifest && manifest.records) ? manifest.records : [];
      for (const record of records) {
        const assets = Array.isArray(record && record.assets) ? record.assets : [];
        for (const asset of assets) {
          const sourcePath = normalizeCompanionResourceSourcePath(asset && asset.sourcePath);
          const url = String((asset && asset.url) || '').trim();
          if (!sourcePath || !isHttpUrl(url)) {
            continue;
          }
          bySourcePath.set(sourcePath, url);
        }
      }
    } catch (error) {
      console.warn(`Companion resource manifest read failed: ${error.message}`);
    }
  }

  if (fs.existsSync(mappingPath)) {
    try {
      mappingConfig = JSON.parse(fs.readFileSync(mappingPath, 'utf8'));
    } catch (error) {
      console.warn(`Companion resource mapping read failed: ${error.message}`);
      mappingConfig = null;
    }
  }

  const configuredBaseUrl = getConfiguredLibraryBaseUrl();
  if (configuredBaseUrl) {
    baseUrl = configuredBaseUrl;
    baseUrlSource = 'configured';
  }

  companionResourcePublishedUrlIndexCache = { bySourcePath, baseUrl, mappingConfig, baseUrlSource };
  return companionResourcePublishedUrlIndexCache;
}

function sanitizeResourcePathSegment(value, preserveDot = false) {
  const pattern = preserveDot ? /[^a-z0-9.-]+/g : /[^a-z0-9-]+/g;
  return String(value || '')
    .toLowerCase()
    .replace(pattern, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeResourcePrefix(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .trim()
    .toLowerCase()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '') + '/';
}

function resolveResourceMapping(normalizedSourcePath, mappingConfig) {
  const fallback = (mappingConfig && mappingConfig.fallback) || { r2Prefix: 'resources/' };
  const rules = Array.isArray(mappingConfig && mappingConfig.rules) ? mappingConfig.rules : [];

  for (const rule of rules) {
    const localPrefixes = Array.isArray(rule.localPrefixes) ? rule.localPrefixes : [];
    for (const localPrefix of localPrefixes) {
      const normalizedPrefix = normalizeResourcePrefix(localPrefix);
      if (normalizedSourcePath.startsWith(normalizedPrefix)) {
        return {
          r2Prefix: normalizeResourcePrefix(rule.r2Prefix || fallback.r2Prefix),
          matchedPrefix: normalizedPrefix
        };
      }
    }
  }

  return {
    r2Prefix: normalizeResourcePrefix(fallback.r2Prefix || 'resources/'),
    matchedPrefix: ''
  };
}

function buildCanonicalResourceUrlFromSourcePath(sourcePath, indexContext) {
  if (!sourcePath) {
    return '';
  }

  const normalizedSourcePath = String(sourcePath).replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalizedSourcePath.split('/').filter(Boolean);
  let objectParts = [];

  if (parts.length >= 4 && String(parts[0]).toLowerCase() === 'books') {
    // Match the current bucket layout used by the uploaded companion resources:
    // books/<series-slug>/<range-slug>/<book-slug>/<original-subpath...>
    objectParts = [
      'books',
      sanitizeResourcePathSegment(parts[1]),
      sanitizeResourcePathSegment(parts[2]),
      sanitizeResourcePathSegment(parts[3]),
      ...parts.slice(4)
    ];
  } else {
    const mapping = resolveResourceMapping(normalizedSourcePath.toLowerCase(), indexContext && indexContext.mappingConfig);
    const matchedSegments = mapping.matchedPrefix.split('/').filter(Boolean).length;
    const keySegments = parts.length > matchedSegments ? parts.slice(matchedSegments) : parts;
    const sanitizedSegments = keySegments.map((segment, index) => {
      const isLast = index === keySegments.length - 1;
      if (!isLast) {
        return sanitizeResourcePathSegment(segment);
      }
      const ext = path.extname(segment).toLowerCase();
      const base = segment.slice(0, segment.length - ext.length);
      const safeBase = sanitizeResourcePathSegment(base);
      const safeExt = sanitizeResourcePathSegment(ext.replace(/^\./, ''), true);
      return safeExt ? `${safeBase}.${safeExt}` : safeBase;
    });
    objectParts = [...mapping.r2Prefix.split('/').filter(Boolean), ...sanitizedSegments];
  }

  const objectKey = objectParts.map((segment) => encodeURIComponent(segment)).join('/');
  const baseUrl = String((indexContext && indexContext.baseUrl) || DEFAULT_LIBRARY_BASE_URL).replace(/\/+$/, '');
  return `${baseUrl}/${objectKey}`;
}

let verifiedCompanionPublications;

function getVerifiedCompanionPublication(resource) {
  if (!verifiedCompanionPublications) {
    const publication = readJsonIfExists('data/companion-resource-publication.json');
    verifiedCompanionPublications = new Map(
      (publication && publication.version === 1 && Array.isArray(publication.resources)
        ? publication.resources : []).map(item => [item.resourceId, item])
    );
  }
  const publication = verifiedCompanionPublications.get(resource && resource.resourceId);
  const sourcePath = normalizeCompanionResourceSourcePath(resource && resource.sourceFile);
  if (!publication || !sourcePath ||
      normalizeCompanionResourceSourcePath(publication.sourceFile) !== sourcePath) {
    return '';
  }
  const index = getCompanionResourcePublishedUrlIndex();
  const mapped = index.bySourcePath.get(sourcePath);
  if (!isHttpUrl(publication.publicUrl)) {
    return '';
  }
  const publishedUrl = new URL(publication.publicUrl);
  if (publishedUrl.protocol !== 'https:' ||
      publishedUrl.origin !== new URL(index.baseUrl).origin ||
      publishedUrl.username || publishedUrl.password || publishedUrl.search || publishedUrl.hash ||
      !publishedUrl.pathname.startsWith('/books/') ||
      !publishedUrl.pathname.includes('/companion-resources/') ||
      !publishedUrl.pathname.endsWith('.pdf')) {
    return '';
  }
  // The verified list is shipped with the site; a local publishing manifest is optional.
  if (!mapped) {
    return index.baseUrlSource === 'configured' ? publication.publicUrl : '';
  }
  const expected = index.baseUrlSource === 'configured'
    ? `${index.baseUrl}${new URL(mapped).pathname}` : String(mapped).trim();
  return publication.publicUrl === expected ? publication.publicUrl : '';
}

function getCompanionResourcePublishedUrl(resource) {
  const status = getCompanionResourceStatus(resource).trim().toLowerCase();
  if (status === 'working') {
    return getVerifiedCompanionPublication(resource);
  }
  if (!['published', 'public', 'live'].includes(status)) {
    return '';
  }

  const directCandidates = [
    resource && resource.publicUrl,
    resource && resource.publishedUrl,
    resource && resource.resourceUrl,
    resource && resource.url,
    resource && resource.fileUrl,
    resource && resource.downloadUrl,
    resource && resource.structural && resource.structural.url
  ];

  for (const candidate of directCandidates) {
    if (isHttpUrl(candidate)) {
      return String(candidate).trim();
    }
  }

  const sourcePath = normalizeCompanionResourceSourcePath(
    resource && (resource.sourceFile || resource.filePath || resource.sourcePath)
  );
  if (!sourcePath) {
    return '';
  }

  const publishedIndex = getCompanionResourcePublishedUrlIndex();
  if (publishedIndex.bySourcePath.has(sourcePath)) {
    const mappedUrl = String(publishedIndex.bySourcePath.get(sourcePath) || '').trim();
    if (!mappedUrl) {
      return '';
    }
    if (publishedIndex.baseUrlSource === 'configured') {
      try {
        const parsed = new URL(mappedUrl);
        return `${publishedIndex.baseUrl}${parsed.pathname}`;
      } catch {
        return mappedUrl;
      }
    }
    return mappedUrl;
  }

  const canSynthesizeUrl = publishedIndex.baseUrlSource === 'configured';
  if (!canSynthesizeUrl) {
    return '';
  }

  const rawSourcePath = String(resource && (resource.sourceFile || resource.filePath || resource.sourcePath) || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!rawSourcePath) {
    return '';
  }

  return buildCanonicalResourceUrlFromSourcePath(rawSourcePath, publishedIndex);
}

function renderCompanionResourceVisitorCard(resource, bookLookup, bookRouteLookup) {
  const audience = getCompanionResourceAudience(resource);
  const summary = (resource && resource.summary) || 'A warm companion resource that extends the story into daily life.';
  const resourceTitle = resource && resource.publicName ? resource.publicName : (resource && resource.title ? resource.title : 'Companion resource');
  const headline = getCompanionResourceVisitorHeadline(resource);
  const resourceType = String((resource && resource.structural && resource.structural.resourceType) || resource.resourceType || 'Resource').trim();
  const resourceHref = getCompanionResourcePublishedUrl(resource);
  const availabilityMarkup = resourceHref
    ? `<a class="button" href="${escapeHtml(resourceHref)}" target="_blank" rel="noopener noreferrer">Open resource file</a>`
    : 'Resource details are coming soon.';
  const storyId = String((resource && resource.structural && resource.structural.storyId) || '').trim().toUpperCase();
  const bookReturn = bookRouteLookup.get(storyId) || null;
  const bookReturnMarkup = bookReturn
    ? `<a class="button" href="${escapeHtml(bookReturn.href)}">About this story and resources</a>`
    : '';

  return `<article class="start-here-item companion-resource-card" data-companion-resource-card data-companion-resource-id="${escapeHtml(resource.resourceId || '')}" data-companion-resource-story-id="${escapeHtml(storyId)}">
    <p class="eyebrow">${escapeHtml(audience)}</p>
    <h3>${escapeHtml(resourceTitle)}</h3>
    <p><strong>${escapeHtml(headline)}</strong></p>
    <p>${escapeHtml(summary)}</p>
    <p><strong>Type:</strong> ${escapeHtml(resourceType)}</p>
    <p>${escapeHtml(getCompanionResourceVisitorIntro(resource))}</p>
    <p>${availabilityMarkup} ${bookReturnMarkup}</p>
  </article>`;
}

function renderCompanionResourceRegistryPage(companionResourceRegistry, site, nav, config, banner, booksData = null, mergedBookIndex = null) {
  const resources = getCompanionResourceRegistryResources(companionResourceRegistry);
  const bookLookup = new Map(((booksData && booksData.books) || []).map((book) => [String(getCanonicalBookId(book)).toUpperCase(), book]));
  const bookRouteLookup = new Map(((mergedBookIndex && mergedBookIndex.records) || [])
    .filter((book) => book && book.id && book.pageHref)
    .map((book) => [String(book.id).toUpperCase(), { href: book.pageHref, title: book.title || book.id }]));
  const audiences = ['Child', 'Parent/Family', 'Educator/Librarian'];
  const groupedResources = audiences.map((audience) => ({
    audience,
    items: resources.filter((resource) => getCompanionResourceAudience(resource) === audience)
  }));
  const storyOptions = [];
  const seenStoryIds = new Set();
  for (const resource of resources) {
    const storyId = String((resource && resource.structural && resource.structural.storyId) || '').trim().toUpperCase();
    if (!storyId || seenStoryIds.has(storyId)) {
      continue;
    }
    seenStoryIds.add(storyId);
    const relatedBook = bookLookup.get(storyId) || null;
    storyOptions.push({
      storyId,
      label: relatedBook ? (getBookPublicTitle(relatedBook) || storyId) : ((resource && resource.structural && resource.structural.storyTitle) || storyId)
    });
  }
  const uniqueCharacters = [...new Set(resources.flatMap((resource) => ((resource && resource.world && resource.world.characters) || [])))];
  const uniquePlaces = [...new Set(resources.flatMap((resource) => ((resource && resource.world && resource.world.places) || [])))];
  const uniqueObjects = [...new Set(resources.flatMap((resource) => ((resource && resource.world && resource.world.objects) || [])))];
  const audienceCards = groupedResources.map(({ audience, items }) => {
    const cardHtml = items.length > 0
      ? `<div class="start-here-grid">${items.map((resource) => renderCompanionResourceVisitorCard(resource, bookLookup, bookRouteLookup)).join('')}</div>`
      : '<p>No resources have been assigned here yet.</p>';

    return `<section class="content-card" data-companion-audience-section aria-labelledby="${escapeHtml(audience.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}">
      <h2 id="${escapeHtml(audience.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}">${escapeHtml(audience)}</h2>
      <p>${escapeHtml(getCompanionResourceVisitorIntro({ structural: { primaryAudience: audience } }))}</p>
      ${cardHtml}
    </section>`;
  }).join('\n\n');

  const storySelectOptions = storyOptions.length > 0
    ? storyOptions.map((option) => `<option value="${escapeHtml(option.storyId)}">${escapeHtml(option.label)}</option>`).join('')
    : '<option value="">No story filters available</option>';

  return renderLayout(
    'Companion Resources',
    'Gentle story extensions for children, families, and educators in Hawkins Hollow.',
    `<section class="content-card" aria-labelledby="visitor-doorway">
      <h2 id="visitor-doorway">Choose a path that fits today</h2>
      <p>Every Hawkins Hollow story has gentle ways to keep the journey going.</p>
      <p>Whether you are reading together at home, sharing a story with a class, or looking for a quiet activity, choose the path that fits today.</p>
    </section>

    <section class="content-card" aria-labelledby="before-you-choose">
      <h2 id="before-you-choose">Before you choose</h2>
      <p>Pick the path that best fits this moment. Each one opens with a welcome, offers one gentle next step, and then helps you continue the story.</p>
      <p>
        <a class="button" href="#child">Children</a>
        <a class="button" href="#parent-family">Parents &amp; Families</a>
        <a class="button" href="#educator-librarian">Educators &amp; Librarians</a>
      </p>
    </section>

    <section class="content-card" aria-labelledby="resource-filter">
      <h2 id="resource-filter">Filter the catalog</h2>
      <p>Choose a story to focus the catalog on its companion resources. Clear the filter to browse everything again.</p>
      <div class="resource-filter-controls">
        <label for="companion-resource-story-filter"><strong>Story</strong></label>
        <select id="companion-resource-story-filter">
          <option value="">All stories</option>
          ${storySelectOptions}
        </select>
        <a class="button" href="resources.html">Show all resources</a>
      </div>
      <p id="resource-filter-status" class="resource-filter-status"></p>
    </section>

    ${audienceCards}

    <script>
      (function() {
        const select = document.getElementById('companion-resource-story-filter');
        const status = document.getElementById('resource-filter-status');
        const sections = Array.from(document.querySelectorAll('[data-companion-audience-section]'));
        const cards = Array.from(document.querySelectorAll('[data-companion-resource-card]'));
        const params = new URLSearchParams(window.location.search);
        const storyFromUrl = (params.get('story') || '').trim().toUpperCase();

        function setStatus(message) {
          if (status) {
            status.textContent = message;
          }
        }

        function applyFilter(storyValue, fromUrl) {
          let matchedCount = 0;

          cards.forEach((card) => {
            const cardStory = String(card.dataset.companionResourceStoryId || '').trim().toUpperCase();
            const matches = !storyValue || cardStory === storyValue;
            card.hidden = !matches;
            if (matches && storyValue) {
              matchedCount += 1;
            }
          });

          sections.forEach((section) => {
            const visibleCards = section.querySelectorAll('[data-companion-resource-card]:not([hidden])');
            section.hidden = Boolean(storyValue) && visibleCards.length === 0;
          });

          if (!storyValue) {
            setStatus('Showing the full catalog. Choose a story to focus the view.');
            return;
          }

          const label = select && select.selectedOptions.length > 0 ? select.selectedOptions[0].textContent : storyValue;
          if (matchedCount > 0) {
            setStatus('Showing companion resources for ' + label + '.');
            return;
          }

          cards.forEach((card) => {
            card.hidden = false;
          });
          sections.forEach((section) => {
            section.hidden = false;
          });
          setStatus('No companion resources are published yet for ' + label + '; showing the full catalog instead.');
          if (fromUrl && select) {
            select.value = '';
          }
        }

        if (select) {
          select.addEventListener('change', function() {
            const nextStory = String(select.value || '').trim().toUpperCase();
            const nextUrl = new URL(window.location.href);
            if (nextStory) {
              nextUrl.searchParams.set('story', nextStory);
            } else {
              nextUrl.searchParams.delete('story');
            }
            window.history.replaceState({}, '', nextUrl.toString());
            applyFilter(nextStory, false);
          });
        }

        if (storyFromUrl && select) {
          select.value = storyFromUrl;
        }
        applyFilter(storyFromUrl, Boolean(storyFromUrl));
      })();
    </script>

    <section class="content-card" aria-labelledby="registry-shared">
      <h2 id="registry-shared">Shared assets in Spencer's First Friend</h2>
      <div class="start-here-grid">
        <article class="start-here-item">
          <h3>Characters</h3>
          <p>${escapeHtml(uniqueCharacters.length > 0 ? uniqueCharacters.join(', ') : 'None yet')}</p>
        </article>
        <article class="start-here-item">
          <h3>Places</h3>
          <p>${escapeHtml(uniquePlaces.length > 0 ? uniquePlaces.join(', ') : 'None yet')}</p>
        </article>
        <article class="start-here-item">
          <h3>Objects</h3>
          <p>${escapeHtml(uniqueObjects.length > 0 ? uniqueObjects.join(', ') : 'None yet')}</p>
        </article>
      </div>
    </section>

    `,
    site,
    nav,
    `${site.domain}/resources.html`,
    config,
    banner
  );
}

function renderUnderConstructionPage(page, site, nav, constructionData, config, banner, mergedBookIndex = null) {
  if (page && page.slug === 'resources') {
    const registry = readJsonIfExists('data/companion-resource-registry.json');
    if (registry && Array.isArray(registry.resources)) {
      return renderCompanionResourceRegistryPage(registry, site, nav, config, banner, readJson('data/books.json'), mergedBookIndex);
    }

    return renderLayout(
      'Companion Resources',
      'Gentle prompts and next steps that help stories continue after the last page.',
      `<section class="content-card" aria-labelledby="resources-doorway">
        <h2 id="resources-doorway">Open the Family Drawer</h2>
        <p><strong>Who this is for:</strong> Families and caregivers who want practical, warm help after the story ends.</p>
        <p><strong>What you can experience:</strong> Useful prompts, shared activities, and ready-to-use ideas you can try right away.</p>
        <p><strong>Where to begin:</strong> <a href="#resources-paths">Choose one gentle next step that fits today</a></p>
      </section>

      <section class="content-card" aria-labelledby="resources-intro">
        <h2 id="resources-intro">Family Resources</h2>
        <p>Sometimes the best part of a story begins after the last page. These pathways help families keep the conversation going together.</p>
      </section>

      <section class="content-card" aria-labelledby="resources-paths">
        <h2 id="resources-paths">Choose a Gentle Next Step</h2>
        <div class="start-here-grid">
          <article class="start-here-item">
            <h3>Read Together</h3>
            <p>Begin with a story, then choose one small question to discuss after reading.</p>
            <a class="button" href="books.html">Browse Books</a>
          </article>

          <article class="start-here-item">
            <h3>Visit a Place</h3>
            <p>Explore the map and pick one place to notice together before bedtime.</p>
            <a class="button" href="map.html">Open the Map</a>
          </article>

          <article class="start-here-item">
            <h3>Meet a Friend</h3>
            <p>Choose a character and talk about one quality your family appreciates.</p>
            <a class="button" href="characters.html">Meet Characters</a>
          </article>

          <article class="start-here-item">
            <h3>Keep Exploring</h3>
            <p>Use search to follow a name, a place, or a feeling through Hawkins Hollow.</p>
            <a class="button" href="books.html#library-search">Open Search</a>
          </article>
        </div>
      </section>

      <section class="content-card" aria-labelledby="resources-next">
        <h2 id="resources-next">Where would you like to wander next?</h2>
        <p><a class="button" href="index.html">Return to Welcome Home</a></p>
      </section>`,
      site,
      nav,
      `${site.domain}/resources.html`,
      config,
      banner
    );
  }

  if (page && page.slug === 'community') {
    return renderLayout(
      'Community',
      'Find your way into Hawkins Hollow through its neighbors, story series, familiar places, free songs, nursery rhymes, and shared discoveries.',
      renderCommunityContent(),
      site,
      nav,
      `${site.domain}/community.html`,
      config,
      banner,
      '',
      '',
      {},
      'body'
    );
  }

  return renderLayout(
    constructionData.title,
    constructionData.message,
    `<section class="hero-card">
      <p class="eyebrow">Under construction</p>
      <h1>${constructionData.title}</h1>
      <p>${constructionData.message}</p>
      <p>
        <a class="button" href="${constructionData.primaryLinkHref}">${constructionData.primaryLinkLabel}</a>
        <a class="button" href="${constructionData.secondaryLinkHref}">${constructionData.secondaryLinkLabel}</a>
      </p>
    </section>`,
    site,
    nav,
    `${site.domain}/`,
    config,
    banner,
    '',
    '',
    {},
    'body'
  );
}

function renderReferenceFallbackPage(page, issue, site, nav, constructionData, config, banner) {
  const isLegacy = page.status === 'legacy';
  const label = isLegacy ? 'Legacy route preserved' : 'Under construction';
  const message = isLegacy
    ? 'This historical route is preserved while its original source record is reconciled.'
    : constructionData.message;

  return renderLayout(
    page.title,
    message,
    `<section class="hero-card">
      <p class="eyebrow">${label}</p>
      <h1>${page.title}</h1>
      <p>${message}</p>
      <p><strong>Unresolved ${issue.type} reference:</strong> ${issue.slug}</p>
      <p><a class="button" href="index.html">Return Home</a></p>
    </section>`,
    site,
    nav,
    `${site.domain}/${page.slug}.html`,
    config,
    banner,
    '',
    '',
    {},
    'body'
  );
}

function renderLegacyPreservedPage(source, site, nav, config, banner) {
  const links = (source.links || []).map((link) =>
    `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`
  ).join(' ');
  const content = [
    source.subtitle ? `<p>${escapeHtml(source.subtitle)}</p>` : '',
    ...(source.summaryOrBodyCopy || []).map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
    source.ageText ? `<p><strong>Age:</strong> ${escapeHtml(source.ageText)}</p>` : '',
    links ? `<p>${links}</p>` : ''
  ].filter(Boolean).join('\n');

  return renderLayout(
    source.pageTitle,
    source.description,
    `<section class="content-card">${content}</section>`,
    site,
    nav,
    `${site.domain}/${source.route}`,
    config,
    banner,
    '',
    'noindex, follow'
  );
}

function getReferenceIssue(page, seriesData, booksData) {
  if (page.template === 'series') {
    const exists = seriesData.series.some((entry) => entry.slug === page.seriesSlug);
    return exists ? null : { type: 'series', slug: page.seriesSlug };
  }

  if (page.template === 'book-detail') {
    const exists = booksData.books.some((entry) => entry.slug === page.bookSlug);
    return exists ? null : { type: 'book', slug: page.bookSlug };
  }

  if (page.status === 'legacy' && page.legacyReference) {
    return page.legacyReference;
  }

  return null;
}

function writePage(fileName, html, outputDir = buildDir) {
  const outputPath = path.join(outputDir, fileName);
  ensureDir(path.dirname(outputPath));
  fs.writeFileSync(outputPath, html, 'utf8');
}

function writePageToOutputs(fileName, html) {
  outputDirs.forEach((outputDir) => writePage(fileName, html, outputDir));
}

function toCanonicalSiteUrl(site, fileName) {
  const normalized = String(fileName || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized === 'index.html') {
    return `${String(site.domain || '').replace(/\/$/, '')}/`;
  }

  return `${String(site.domain || '').replace(/\/$/, '')}/${normalized}`;
}

function buildSitemapXml(site, routeNames) {
  const routes = Array.from(routeNames)
    .filter((route) => route && route !== 'sitemap.xml')
    .sort((a, b) => a.localeCompare(b));

  const urls = routes.map((route) => `  <url>\n    <loc>${toCanonicalSiteUrl(site, route)}</loc>\n  </url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

function projectPublicSearchIndex(searchIndex) {
  const recordFields = [
    'type', 'id', 'title', 'series', 'href', 'asin', 'amazonUrl', 'summary',
    'imageUrl', 'youtubeUrl', 'theme', 'ageLane', 'keywords', 'searchText'
  ];
  const records = (searchIndex.records || []).map((record) => {
    const publicRecord = Object.fromEntries(recordFields
      .filter((field) => Object.prototype.hasOwnProperty.call(record, field))
      .map((field) => [field, record[field]]));
    publicRecord.purchaseLinks = {
      paperback: record.purchaseLinks && record.purchaseLinks.paperback || '',
      hardcover: record.purchaseLinks && record.purchaseLinks.hardcover || '',
      kindle: record.purchaseLinks && record.purchaseLinks.kindle || ''
    };
    publicRecord.participants = (record.participants || [])
      .map((person) => ({ canonicalId: person.canonicalId || '', name: person.name || '' }));
    publicRecord.literalLocations = (record.literalLocations || []).filter((name) => typeof name === 'string');
    publicRecord.canonicalLocations = (record.canonicalLocations || []).map((place) => ({
      id: place.id || '',
      name: place.name || '',
      type: place.type || '',
      href: place.href || ''
    }));
    return publicRecord;
  });
  const vocabulary = searchIndex.freebieSearch && searchIndex.freebieSearch.vocabulary || {};

  return {
    summary: searchIndex.summary,
    freebieSearch: {
      vocabulary: {
        participants: (vocabulary.participants || [])
          .map((person) => ({ canonicalId: person.canonicalId || '', name: person.name || '' })),
        uniqueParticipantFirstNames: (vocabulary.uniqueParticipantFirstNames || [])
          .filter((name) => typeof name === 'string'),
        places: (vocabulary.places || [])
          .map((place) => ({ id: place.id || '', name: place.name || '', type: place.type || '' })),
        literalLocations: (vocabulary.literalLocations || [])
          .filter((name) => typeof name === 'string')
      }
    },
    records
  };
}

function projectPublicEntityIndex(entityIndex) {
  const projectPlace = (place) => ({
    type: place.type,
    id: place.id,
    name: place.name,
    href: place.href,
    entityPageHref: place.entityPageHref
  });
  return {
    byType: {
      environments: (entityIndex.byType.environments || []).map(projectPlace),
      landmarks: (entityIndex.byType.landmarks || []).map(projectPlace)
    }
  };
}

function projectPublicEntityGraph(entityGraph) {
  return {
    nodes: (entityGraph.nodes || []).map((node) => ({
      id: node.id,
      entityType: node.entityType,
      entityId: node.entityId,
      name: node.name,
      href: node.href
    })),
    edges: (entityGraph.edges || []).map((edge) => ({
      from: edge.from,
      to: edge.to,
      relationshipType: edge.relationshipType
    }))
  };
}

function projectPublicDiscoveryIndex(discoveryIndex) {
  return {
    records: (discoveryIndex.records || []).map((record) => ({
      type: record.type,
      id: record.id,
      title: record.title,
      href: record.href,
      summary: record.summary,
      image: record.image,
      series: record.series,
      seriesSlug: record.seriesSlug,
      readingGuidance: record.readingGuidance,
      tags: (record.tags || []).map((tag) => ({
        kind: tag.kind,
        label: tag.label
      })),
      related: (record.related || []).map((related) => ({
        type: related.type,
        title: related.title,
        href: related.href
      }))
    })),
    facets: (discoveryIndex.facets || []).map((facet) => ({
      kind: facet.kind,
      label: facet.label,
      count: facet.count
    }))
  };
}

function writePublicGeneratedArtifacts(outputDir, { searchIndex, entityIndex, entityGraph, discoveryIndex }) {
  const generatedOutputDir = path.join(outputDir, 'generated');
  ensureDir(generatedOutputDir);
  const payloads = {
    'entity-graph.json': projectPublicEntityGraph(entityGraph),
    'entity-index.json': projectPublicEntityIndex(entityIndex),
    'public-discovery-index.json': projectPublicDiscoveryIndex(discoveryIndex),
    'search-index.json': projectPublicSearchIndex(searchIndex)
  };
  for (const name of PUBLIC_GENERATED_ARTIFACTS) {
    fs.writeFileSync(path.join(generatedOutputDir, name), `${JSON.stringify(payloads[name], null, 2)}\n`, 'utf8');
  }
}

function copyStaticSiteAssets(outputDir) {
  fs.copyFileSync(path.join(root, 'styles.css'), path.join(outputDir, 'styles.css'));
  fs.writeFileSync(path.join(outputDir, '.nojekyll'), '');
  fs.writeFileSync(
    path.join(outputDir, 'CNAME'),
    `${new URL(readJson('data/site.json').domain).hostname}\n`,
    'utf8'
  );
  const rootEntries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (!entry.isFile()) {
      continue;
    }
    const isGoogleVerificationFile = /^google[\w-]+\.html$/i.test(entry.name);
    const isRobotsFile = entry.name.toLowerCase() === 'robots.txt';
    const isIndexNowKeyFile = /^[a-f0-9]{32,128}\.txt$/i.test(entry.name);
    if (!isGoogleVerificationFile && !isRobotsFile && !isIndexNowKeyFile) {
      continue;
    }
    fs.copyFileSync(path.join(root, entry.name), path.join(outputDir, entry.name));
  }
  if (fs.existsSync(path.join(root, 'assets'))) {
    copyDir(path.join(root, 'assets'), path.join(outputDir, 'assets'));
  }
  ensureDir(path.join(outputDir, 'images'));
  if (!fs.existsSync(path.join(outputDir, 'images', 'placeholder-banner.jpg'))) {
    fs.writeFileSync(path.join(outputDir, 'images', 'placeholder-banner.jpg'), 'placeholder-banner');
  }
  if (!fs.existsSync(path.join(outputDir, 'images', 'placeholder-cover.jpg'))) {
    fs.writeFileSync(path.join(outputDir, 'images', 'placeholder-cover.jpg'), 'placeholder-cover');
  }
}

async function buildSite() {
  const libraryArtifacts = writeLibraryArtifacts(root);
  if (libraryArtifacts.missingLibrary || libraryArtifacts.summary.fileCount === 0) {
    throw new Error('Cannot build the site without a current, non-empty Library scan.');
  }
  const amazonArtifacts = writeAmazonKdpArtifact(root);
  console.log(
    `Library index updated: ${libraryArtifacts.summary.fileCount} files, ${libraryArtifacts.summary.indexedBooks} book records.`
  );
  if (amazonArtifacts.summary.missingWorkbook) {
    console.log('Amazon workbook not found. Skipping Amazon KDP index generation.');
  } else {
    console.log(
      `Amazon index updated: ${amazonArtifacts.summary.recordCount} records, ${amazonArtifacts.summary.liveCount} live listings.`
    );
  }

  const site = readJson('data/site.json');
  const nav = readJson('data/navigation.json');
  const pages = readJson('data/pages.json').pages;
  const legacyContent = readJsonIfExists('data/legacy-content.json');
  const legacyPageByRoute = new Map(((legacyContent && legacyContent.pages) || [])
    .map((legacyPage) => [String(legacyPage.route || '').toLowerCase(), legacyPage]));
  const seriesData = readJson('data/series.json');
  const booksData = readJson('data/books.json');
  const charactersData = readJson('data/characters.json');
  const constructionData = readJson('data/under-construction.json');
  const config = readJson('data/site-config.json');
  const banners = readJson('data/banners.json');
  const companionResourceRegistry = readJsonIfExists('data/companion-resource-registry.json');
  const authorityRegistry = loadCanonicalAuthorityRegistry();
  const libraryScan = readJson('generated/library-scan.json');
  const libraryIndex = readJson('generated/library-index.json');
  if (libraryIndex.missingLibrary || !Array.isArray(libraryIndex.books) || libraryIndex.books.length === 0) {
    throw new Error('Current Library index is missing or contains no indexed records.');
  }
  const amazonIndex = amazonArtifacts.summary.missingWorkbook
    ? { records: [] }
    : readJson('generated/amazon-index.json');
  const catalog = reconcileCatalog(booksData.books, libraryIndex.books, amazonIndex.records);
  // Distribution-independent release gate; retain existing canonical route machinery.
  const liveBookIds = catalog.releasedIds;
  fs.writeFileSync(path.join(root,'generated','public-book-catalog-report.json'), JSON.stringify(catalog.report,null,2)+'\n');
  const indexedBooks = catalog.indexedBooks
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));
  const publicLibraryIndex = {
    ...libraryIndex,
    summary: { ...(libraryIndex.summary || {}), indexedBooks: indexedBooks.length },
    books: indexedBooks
  };
  const canonicalBookRouteRegistry = createCanonicalBookRouteRegistry(indexedBooks, getBookPageHref, liveBookIds);
  const freebieRoutingRecords = readFreebieYoutubeRouting();
  const freebieArtifacts = writeFreebieManuscriptArtifact(root, libraryIndex);
  const freebieRoutingById = new Map(freebieRoutingRecords.map((record) => [record.canonicalId, record]));
  const freebieTitleArtPublication = readJsonIfExists('generated/freebie-title-art-publication.json');
  const freebieRecords = attachPublishedTitleArt(freebieArtifacts.records, freebieTitleArtPublication);
  console.log(`Checked-in freebie YouTube routing loaded: ${freebieRoutingRecords.length} validated mappings.`);
  console.log(
    `Freebie manuscripts extracted: ${freebieArtifacts.summary.songCount} songs, ${freebieArtifacts.summary.rhymeCount} nursery rhymes (${freebieArtifacts.summary.withheldCount} withheld).`
  );
  console.log(
    `Freebie title-art publication attached: ${freebieRecords.filter((record) => record.illustrationPublished).length} verified external URLs.`
  );
  const amazonLookup = buildAmazonLookup(amazonIndex);
  const mergedBookIndex = createMergedBookIndex(publicLibraryIndex, amazonLookup);
  const mergedBookIndexPath = writeMergedBookIndex(root, mergedBookIndex);
  const resourcesData = readJson('data/resources.json');
  const characterCanonArtifacts = writeCharacterCanonArtifact(root, charactersData, libraryScan);
  const characterCanonIndex = readJson('generated/character-canon-index.json');
  const worldCanonArtifacts = writeWorldCanonArtifacts(root, charactersData, libraryScan);
  const worldCanonIndex = readJson('generated/world-canon-index.json');
  const entityIndex = createEntityIndex(
    mergedBookIndex,
    charactersData,
    characterCanonIndex,
    worldCanonIndex,
    resourcesData,
    libraryScan,
    authorityRegistry
  );
  const entityIndexPath = writeEntityIndex(root, entityIndex);
  const entityGraph = createEntityGraph(entityIndex);
  const entityGraphPath = writeEntityGraph(root, entityGraph);
  const freebieDiscoveryRecords = createFreebieDiscoveryRecords(
    freebieRecords,
    charactersData.characters || [],
    entityIndex,
    getFreebieDetailHref,
    freebieRoutingById
  );
  const freebieSearchVocabulary = createFreebieDiscoveryVocabulary(
    freebieDiscoveryRecords,
    charactersData.characters || [],
    entityIndex
  );
  const freebiePageAssociationIndex = createFreebiePageAssociationIndex(
    freebieDiscoveryRecords,
    charactersData.characters || [],
    entityIndex.entities || []
  );
  const associationReport = freebiePageAssociationIndex.report;
  console.log(
    `Freebie page associations: characters ${associationReport.characters.pagesWithAtLeastOneSong} pages with Songs (${associationReport.characters.totalSongAssociations} associations) / ${associationReport.characters.pagesWithAtLeastOneNurseryRhyme} pages with Nursery Rhymes (${associationReport.characters.totalNurseryRhymeAssociations} associations); environments ${associationReport.environmentPages.pagesWithAtLeastOneSong} pages with Songs (${associationReport.environmentPages.totalSongAssociations} associations) / ${associationReport.environmentPages.pagesWithAtLeastOneNurseryRhyme} pages with Nursery Rhymes (${associationReport.environmentPages.totalNurseryRhymeAssociations} associations); landmarks ${associationReport.landmarkPages.pagesWithAtLeastOneSong} pages with Songs (${associationReport.landmarkPages.totalSongAssociations} associations) / ${associationReport.landmarkPages.pagesWithAtLeastOneNurseryRhyme} pages with Nursery Rhymes (${associationReport.landmarkPages.totalNurseryRhymeAssociations} associations); ${associationReport.unattachedRouteLocationCount} literal Route locations unattached (${associationReport.unattachedRouteLocationValues.length} distinct): ${associationReport.unattachedRouteLocationValues.join(' | ')}.`
  );
  if (associationReport.unresolvedParticipants.length || associationReport.unresolvedLocations.length || associationReport.unresolvedFreebieDetailLinks.length) {
    console.warn(`Unresolved canonical freebie associations: ${JSON.stringify({
      participants: associationReport.unresolvedParticipants,
      locations: associationReport.unresolvedLocations,
      detailLinks: associationReport.unresolvedFreebieDetailLinks
    })}`);
  }
  const searchIndex = createSearchIndexFromEntityIndex(entityIndex, freebieDiscoveryRecords, freebieSearchVocabulary);
  const searchEntityByTypeAndId = new Map((entityIndex.entities || [])
    .map((entity) => [`${entity.type}:${String(entity.id || '').toUpperCase()}`, entity]));
  searchIndex.records = searchIndex.records.filter((record) => record.type !== 'book'
    || isKdpLiveBook(record, liveBookIds));
  searchIndex.records = searchIndex.records.filter((record) => {
    if (record.type === 'book' || record.type === 'song' || record.type === 'rhyme') return true;
    if (record.type === 'page') return getPublicSurfaceEligibility({ route: record.href }).search;
    const entity = searchEntityByTypeAndId.get(`${record.type}:${String(record.id || '').toUpperCase()}`);
    return entity && getPublicSurfaceEligibility({ entity }).search;
  });
  searchIndex.summary.totalRecords = searchIndex.records.length;
  searchIndex.summary.byType.books = searchIndex.records.filter((record) => record.type === 'book').length;
  const searchIndexPath = writeSearchIndex(root, searchIndex);
  const publicEntityIndex = createPublicEntityIndex(
    entityIndex,
    (book) => isKdpLiveBook(book, liveBookIds)
  );
  const publicEntityGraph = createPublicEntityGraph(entityGraph, publicEntityIndex);
  const publicEntityByTypeAndId = new Map((publicEntityIndex.entities || [])
    .map((entity) => [`${entity.type}:${String(entity.id || '').toUpperCase()}`, entity]));
  const publicSearchRecords = searchIndex.records.filter((record) => {
    if (record.type === 'song' || record.type === 'rhyme') return true;
    if (record.type === 'book') return isKdpLiveBook(record, liveBookIds);
    if (record.type === 'page') return getPublicSurfaceEligibility({ route: record.href }).search;
    const entity = publicEntityByTypeAndId.get(`${record.type}:${String(record.id || '').toUpperCase()}`);
    return entity && getPublicSurfaceEligibility({ entity }).search;
  });
  projectStoryMasters(null, 'full-corpus', false);
  const storyMasterIndex = readJsonIfExists('generated/story-master-index.json');
  const libraryBookById = new Map(indexedBooks.map((book) => [String(book.id || '').toUpperCase(), book]));
  const bookModelByDiscoveryId = new Map((booksData.books || []).map((book) => [getCanonicalBookId(book).toUpperCase(), book]));
  const storyMasterByDiscoveryId = new Map(
    ((storyMasterIndex && storyMasterIndex.records) || [])
      .map((record) => [String(record && record.discoveryId || record && record.id || '').toUpperCase(), record])
      .filter((entry) => Boolean(entry[0]))
  );
  const bookModelByCanonicalId = new Map(
    (booksData.books || [])
      .map((modelBook) => [getCanonicalBookId(modelBook).toUpperCase(), modelBook])
      .filter((entry) => Boolean(entry[0]))
  );
  const characterByCanonicalId = new Map(
    (charactersData.characters || [])
      .map((character) => [String(((character.identity && character.identity.canonicalId) || '').trim()).toUpperCase(), character])
      .filter((entry) => Boolean(entry[0]))
  );
  const characterByName = new Map(
    (charactersData.characters || [])
      .map((character) => [normalizeCharacterNameKey(character.name), character])
      .filter((entry) => Boolean(entry[0]))
  );
  const storyMasterPresentationReport = [];
  const characterDiscovery = new Map();
  const themeDiscovery = new Map();
  const bookPresentationModelsById = new Map();
  for (const book of indexedBooks) {
    const bookId = String(book.id || '').toUpperCase();
    const presentationModel = createBookPagePresentationModel(
      book,
      bookModelByCanonicalId.get(bookId) || null,
      storyMasterByDiscoveryId.get(bookId) || null,
      characterByCanonicalId,
      companionResourceRegistry
    );
    bookPresentationModelsById.set(bookId, presentationModel);
    if (presentationModel.storyMasterWebsiteDescription) {
      storyMasterPresentationReport.push({
        discoveryId: bookId,
        field: 'websiteDescription',
        ...presentationModel.storyMasterWebsiteDescription.provenance
      });
    }
    for (const participant of presentationModel.characters.resolvedParticipants) {
      const entries = characterDiscovery.get(participant.canonicalId) || [];
      entries.push({
        bookId,
        bookHref: getBookPageHref(book),
        sourceField: participant.provenance.sourceField,
        sourceDocument: participant.provenance.sourceDocument,
        sourceSection: participant.provenance.sourceSection,
        sourceLabel: participant.provenance.sourceLabel
      });
      characterDiscovery.set(participant.canonicalId, entries);
    }
    for (const theme of (presentationModel.themes && presentationModel.themes.values) || []) {
      const normalized = String(theme || '').trim().toLowerCase();
      if (!normalized) continue;
      const entry = themeDiscovery.get(normalized) || { theme, books: [] };
      entry.books.push({ bookId, bookHref: getBookPageHref(book) });
      themeDiscovery.set(normalized, entry);
    }
  }
  const characterBookDiscoveryById = new Map(Array.from(characterDiscovery, ([canonicalCharacterId, associations]) => {
    const books = associations.map((association) => {
      const libraryBook = libraryBookById.get(String(association.bookId || '').toUpperCase());
      const bookModel = bookModelByDiscoveryId.get(String(association.bookId || '').toUpperCase());
      const route = canonicalBookRouteRegistry.get(String(association.bookId || '').toUpperCase());
      if (!libraryBook || !route || route !== association.bookHref) return null;
      const coverAligned = Boolean(bookModel && bookModel.coverImage
        && normalizeCharacterNameKey(bookModel.title) === normalizeCharacterNameKey(libraryBook.title));
      const storyMasterRecord = storyMasterByDiscoveryId.get(String(association.bookId || '').toUpperCase());
      const storyMasterDescription = storyMasterRecord && storyMasterRecord.fields
        ? (storyMasterRecord.fields.websiteDescription && String(storyMasterRecord.fields.websiteDescription.value || '').trim())
          || (storyMasterRecord.fields.shortDescription && String(storyMasterRecord.fields.shortDescription.value || '').trim())
          || ''
        : '';
      return {
        title: libraryBook.title,
        href: route,
        series: libraryBook.series,
        coverImage: coverAligned ? String(bookModel.coverImage).replace(/^\//, '') : '',
        coverStatus: coverAligned ? 'aligned-book-model-cover' : 'withheld-unproven-cover',
        description: storyMasterDescription || bookModel?.description || ''
      };
    }).filter(Boolean).sort((first, second) => String(first.href).localeCompare(String(second.href)));
    return [canonicalCharacterId, books];
  }));
  const discoveryBookMetadata = new Map(indexedBooks.map(book => {
    const id = String(book.id || '').toUpperCase();
    const model = bookModelByCanonicalId.get(id) || {};
    const presentation = bookPresentationModelsById.get(id) || {};
    const collection = (seriesData.series || []).find(series => series.slug === model.seriesSlug || series.title === book.series) || {};
    const aligned = normalizeCharacterNameKey(model.title) === normalizeCharacterNameKey(book.title);
    return [id, { series: book.series || '', seriesSlug: model.seriesSlug || '',
      summary: (presentation.storyMasterWebsiteDescription || presentation.storyMasterShortDescription || {}).value || model.description || (collection.description ? 'From the ' + book.series + ' collection: ' + collection.description : ''),
      readingGuidance: (presentation.readingAge || {}).value || model.sourceMetadata?.ageRange || (collection.presentationAuthority || {}).audience || (collection.editorial || {}).audienceText || '',
      image: aligned ? model.coverImage || '' : '', feelings: model.feelings || [], availability: model.publicAvailability ? {state:model.publicAvailability.state,print:model.publicAvailability.print,subscription:model.publicAvailability.subscription,printEditions:[]} : null }];
  }));
  const discoveryBookThemes = new Map(indexedBooks.map(book => {
    const id = String(book.id || '').toUpperCase();
    return [id, [...((bookPresentationModelsById.get(id).themes || {}).values || []), ...((bookModelByCanonicalId.get(id) || {}).themes || [])]];
  }));
  const discoveryBookReviews = loadBookDiscoveryAnnotations({
    libraryRoot: path.join(root, 'Library'),
    data: JSON.parse(fs.readFileSync(path.join(root, 'data', 'discovery-book-annotations.json'), 'utf8')),
    eligibleBookIds: new Set(publicSearchRecords.filter(record => record.type === 'book').map(record => String(record.id).toUpperCase()))
  });
  const reviewReportDirectory = path.join(root, 'generated', 'validation');
  fs.mkdirSync(reviewReportDirectory, { recursive: true });
  fs.writeFileSync(path.join(reviewReportDirectory, 'discovery-book-review.json'), JSON.stringify(discoveryBookReviews.report, null, 2) + '\n');
  if (discoveryBookReviews.report.withheld.length) console.warn('Book discovery reviews withheld:', discoveryBookReviews.report.withheld);
  const publicDiscoveryIndex = createPublicDiscoveryIndex(
    publicSearchRecords.filter((record) => record.type !== 'page'),
    publicEntityIndex,
    publicEntityGraph,
    freebieDiscoveryRecords,
    Array.from(characterDiscovery, ([canonicalCharacterId, books]) => ({ canonicalCharacterId, characterName: (characterByCanonicalId.get(canonicalCharacterId) || {}).name, books })),
    discoveryBookThemes,
    discoveryBookMetadata,
    discoveryBookReviews.tagsById
  );
  for (const record of publicDiscoveryIndex.records) {
    if (['environment', 'landmark'].includes(record.type) && !record.image) {
      const entity = publicEntityByTypeAndId.get(record.type + ':' + String(record.id).toUpperCase());
      if (entity) record.image = getPlaceThumbnailPath(entity);
    }
  }
  validateDestinations(require('../data/page-themes.json'), entityIndex, publicDiscoveryIndex);
  const publicDiscoveryIndexPath = path.join(root, 'generated', 'public-discovery-index.json');
  fs.writeFileSync(publicDiscoveryIndexPath, `${JSON.stringify(publicDiscoveryIndex, null, 2)}\n`, 'utf8');
  console.log(`Search index updated: ${searchIndex.summary.totalRecords} records.`);
  console.log(
    `Merged book index updated: ${mergedBookIndex.summary.recordCount} records (${mergedBookIndex.summary.withAmazonDataCount} with Amazon data).`
  );
  console.log(
    `Character canon index updated: ${characterCanonArtifacts.summary.recordCount} records (${characterCanonArtifacts.summary.withSourceDocumentCount} with source documents).`
  );
  console.log(
    `World canon index updated: ${worldCanonArtifacts.summary.totalRecords} records (relationships ${worldCanonArtifacts.summary.relationships}, environments ${worldCanonArtifacts.summary.environments}, landmarks ${worldCanonArtifacts.summary.landmarks}).`
  );
  console.log(`Entity index updated: ${entityIndex.summary.totalEntities} entities.`);
  if (entityIndex.canonicalAuthoritySelection) {
    const relationshipAuthority = entityIndex.canonicalAuthoritySelection.relationships;
    const environmentAuthority = entityIndex.canonicalAuthoritySelection.environments;
    console.log(
      `Canonical authority selection: relationships -> ${relationshipAuthority.authority} via ${relationshipAuthority.source}; environments -> ${environmentAuthority.authority} via ${environmentAuthority.source}.`
    );
  }
  console.log(
    `Entity graph updated: ${entityGraph.summary.nodeCount} nodes, ${entityGraph.summary.edgeCount} edges (${entityGraph.summary.unresolvedMentionCount} unresolved mentions).`
  );


  const pageDefinitions = pages.map((page) => ({ ...page }));
  pageDefinitions.push({ slug: 'theme-songs', title: 'Theme Songs', template: 'theme-song-library' });
  const existingSlugs = new Set(pageDefinitions.map((page) => page.slug));
  for (const item of nav.items) {
    const slug = item.href.replace(/\.html$/, '');
    if (!existingSlugs.has(slug)) {
      pageDefinitions.push({
        slug,
        title: item.label,
        template: 'under-construction'
      });
      existingSlugs.add(slug);
    }
  }

  const pageReferenceIssues = new Map();
  for (const page of pageDefinitions) {
    const legacySource = page.status === 'legacy'
      ? legacyPageByRoute.get(`${page.slug}.html`.toLowerCase())
      : null;
    const issue = legacySource ? null : getReferenceIssue(page, seriesData, booksData);
    if (issue) {
      const fallbackAction = page.status === 'legacy' ? 'legacy' : 'under-construction';
      console.warn(
        `[recovery warning] page "${page.slug}": missing ${issue.type} reference "${issue.slug}"; fallback action: ${fallbackAction}`
      );
      pageReferenceIssues.set(page.slug, issue);
    }
  }

  outputDirs.forEach((outputDir) => resetDir(outputDir));
  outputDirs.forEach((outputDir) => copyStaticSiteAssets(outputDir));
  await writePlaceThumbnails(entityIndex);
  await writeRelationshipPortraits(entityIndex);
  await writeHomepagePreviews();

  const sitemapRoutes = new Set();
  const writePageToOutputsAndTrack = (fileName, html) => {
    if (fileName !== 'sitemap.xml') {
      sitemapRoutes.add(fileName);
    }
    writePageToOutputs(fileName, html);
  };


  const publicPageSurfaces = [];
  for (const page of pageDefinitions) {
    const banner = getBannerForPage(page, banners);
    const referenceIssue = pageReferenceIssues.get(page.slug);
    const legacySource = page.status === 'legacy'
      ? legacyPageByRoute.get(`${page.slug}.html`.toLowerCase())
      : null;
    let html = '';
    if (legacySource) {
      html = renderLegacyPreservedPage(legacySource, site, nav, config, banner);
    } else if (referenceIssue) {
      html = renderReferenceFallbackPage(page, referenceIssue, site, nav, constructionData, config, banner);
    } else if (page.slug === 'storybook-series') {
      html = renderCompatibilityRedirect(site, {
        route: 'storybook-series.html',
        targetRoute: 'storybook-shelf.html'
      });
    } else if (page.slug === 'theme-songs') {
      html = renderLayout('Theme Songs', 'Listen to the full themes for Hawkins Hollow books, characters, relationships, and places. Choose a song or enjoy a random playlist.', renderThemeLibrary({ previewBase: process.env.HH_THEME_SONG_PREVIEW_BASE || '' }), site, nav, `${site.domain}/theme-songs.html`, config, banners.home, '', '', {}, 'body');
    } else if (page.slug === 'index') {
      html = renderLandingPage(page, site, nav, config, banner, seriesData);
    } else if (page.slug === 'characters') {
      html = renderCharactersPage(site, nav, charactersData, config, banner);
    } else if (page.template === 'article') {
      html = renderArticlePage(page, site, nav, config, banner, libraryIndex, amazonLookup, entityIndex, publicDiscoveryIndex);
    } else if (page.template === 'series') {
      html = renderSeriesPage(page, site, nav, seriesData, booksData, config, banner, amazonLookup, canonicalBookRouteRegistry);
    } else if (page.template === 'book-detail') {
      html = renderBookDetailPage(page, site, nav, booksData, config, banner);
    } else {
      html = renderUnderConstructionPage(page, site, nav, constructionData, config, banner, mergedBookIndex);
    }

    const pageRoute = page.slug === 'index' ? 'index.html' : `${page.slug}.html`;
    writePageToOutputs(pageRoute, html);
    const eligibility = getPublicSurfaceEligibility({ route: pageRoute, legacy: page.status === 'legacy' });
    publicPageSurfaces.push({ route: pageRoute, ...eligibility });
    if (eligibility.sitemap) sitemapRoutes.add(pageRoute);
  }

  const featuredCharacters = charactersData.characters
    .filter((character) => character.published !== false)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const characterExperienceBanner = (banners && (banners.characters || banners['meet-the-family'])) || null;
  const publicContinuationSurfaces = [];
  const characterContinuationSearchRecords = [];
  for (const character of featuredCharacters) {
    const canonicalCharacterId = String(character.identity && character.identity.canonicalId || '').toUpperCase();
    const experienceAsset = resolveCharacterExperienceAsset(character, charactersData, booksData, entityIndex, characterBookDiscoveryById.get(canonicalCharacterId) || [], storyMasterIndex);
    const characterEntity = (entityIndex.byType.characters || [])
      .find((entity) => entity.slug === character.slug);
    if (!characterEntity) {
      throw new Error(`Missing canonical entity for published Character "${character.slug}".`);
    }
    writePageToOutputs(
      path.join('characters', `${character.slug}.html`),
      renderCharacterExperiencePage(
        experienceAsset,
        site,
        nav,
        config,
        characterExperienceBanner,
        freebiePageAssociationIndex.byCharacterCanonicalId.get(canonicalCharacterId) || [],
        getPublicSurfaceEligibility({ entity: characterEntity }).sitemap
          ? characterEntity.entityPageHref || ''
          : ''
      )
    );
    const characterRoute = path.join('characters', `${character.slug}.html`);
    sitemapRoutes.add(characterRoute);
    const normalizedCharacterRoute = characterRoute.split(path.sep).join('/');
    publicPageSurfaces.push({
      route: normalizedCharacterRoute,
      ...getPublicSurfaceEligibility({ route: normalizedCharacterRoute }),
      search: getPublicSurfaceEligibility({ entity: characterEntity }).search
    });
    for (const continuationType of ['stories', 'places', 'people', 'relationships']) {
      const route = path.join('characters', `${character.slug}-${continuationType}.html`);
      const eligibility = getPublicSurfaceEligibility({ continuationType, experience: experienceAsset });
      const normalizedRoute = route.split(path.sep).join('/');
      publicContinuationSurfaces.push({ route: normalizedRoute, ...eligibility });
      if (eligibility.generated) {
        writePageToOutputs(
          route,
          renderCharacterContinuationPage(experienceAsset, continuationType, site, nav, config, characterExperienceBanner, eligibility.robots)
        );
      }
      if (eligibility.search) {
        const searchRecord = createCharacterContinuationSearchRecord(experienceAsset, continuationType, normalizedRoute);
        if (searchRecord) characterContinuationSearchRecords.push(searchRecord);
      }
      if (eligibility.sitemap) sitemapRoutes.add(route);
    }
  }

  const indexedSearchRoutes = new Set(searchIndex.records.map((record) => record.href));
  for (const record of characterContinuationSearchRecords) {
    if (indexedSearchRoutes.has(record.href)) {
      throw new Error(`Duplicate public search destination for Character continuation "${record.href}".`);
    }
    indexedSearchRoutes.add(record.href);
  }
  const eligibleContinuationRoutes = new Set(publicContinuationSurfaces
    .filter((surface) => surface.search)
    .map((surface) => surface.route));
  if (eligibleContinuationRoutes.size !== characterContinuationSearchRecords.length
    || characterContinuationSearchRecords.some((record) => !eligibleContinuationRoutes.has(record.href))) {
    throw new Error('Eligible Character continuation routes and search records do not match.');
  }
  const lastCharacterRecordIndex = searchIndex.records.reduce(
    (lastIndex, record, index) => (record.type === 'character' ? index : lastIndex),
    -1
  );
  searchIndex.records.splice(lastCharacterRecordIndex + 1, 0, ...characterContinuationSearchRecords);
  searchIndex.summary.totalRecords = searchIndex.records.length;
  searchIndex.summary.byType.characterContinuations = characterContinuationSearchRecords.length;
  writeSearchIndex(root, searchIndex);

  const companionResourceCharacterIndex = new Map();
  const companionResourceCharacterUnresolved = [];
  for (const resource of getCompanionResourceRegistryResources(companionResourceRegistry)) {
    for (const rawValue of ((resource && resource.world && resource.world.characters) || [])) {
      const character = characterByName.get(normalizeCharacterNameKey(rawValue));
      const association = {
        resourceId: resource.resourceId || '',
        resourceName: resource.publicName || resource.title || resource.resourceId || '',
        sourceFile: resource.sourceFile || resource.filePath || '',
        rawValue,
        sourceField: 'world.characters'
      };
      if (!character || !character.identity || !character.identity.canonicalId) {
        companionResourceCharacterUnresolved.push({ ...association, resolutionStatus: 'unresolved' });
        continue;
      }
      const canonicalCharacterId = character.identity.canonicalId;
      const entries = companionResourceCharacterIndex.get(canonicalCharacterId) || [];
      entries.push({ ...association, canonicalCharacterId, resolutionStatus: 'exact' });
      companionResourceCharacterIndex.set(canonicalCharacterId, entries);
    }
  }
  const environmentByCanonicalId = new Map(
    (((worldCanonIndex && worldCanonIndex.byType && worldCanonIndex.byType.environments) || []))
      .map((environment) => [String(environment.id || '').trim().toUpperCase(), environment])
      .filter((entry) => Boolean(entry[0]))
  );
  for (const book of indexedBooks) {
    const storyBook = bookModelByCanonicalId.get((book.id || '').toUpperCase()) || null;
    const presentationModel = bookPresentationModelsById.get(String(book.id || '').toUpperCase());
    if (!presentationModel) throw new Error(`Missing current Book presentation model for "${book.id || ''}".`);
    const storyCharacters = resolveStoryCharactersForBook(storyBook || book, characterByCanonicalId);
    const detailHref = getCanonicalBookRoute(book, canonicalBookRouteRegistry);
    if (!detailHref) {
      console.warn(`[book route warning] skipped indexed Book "${book.id || ''}": no unambiguous canonical route.`);
      continue;
    }
    const charactersHref = storyCharacters.length > 0 ? getBookCharactersRoute(detailHref) : '';
    writePageToOutputs(
      detailHref,
      renderIndexedBookDetailPage(book, site, nav, config, amazonLookup, {
        detailHref,
        discoveryIndex: publicDiscoveryIndex,
        storyCharacters,
        storyCharactersPageHref: charactersHref.replace(/^books\//, ''),
        bookModelByCanonicalId,
        characterByCanonicalId,
        environmentByCanonicalId,
        companionResourceRegistry,
        presentationModel
      })
    );
    publicPageSurfaces.push({
      route: detailHref,
      ...getPublicSurfaceEligibility({ route: detailHref })
    });
    sitemapRoutes.add(detailHref);
    if (charactersHref) {
      writePageToOutputs(
        charactersHref,
        renderStoryCharactersPage(storyBook || book, storyCharacters, {
          detailHref,
          charactersHref,
          bookTitle: getBookPublicTitle(book) || getCanonicalBookId(book)
        }, site, nav, config)
      );
      sitemapRoutes.add(charactersHref);
      publicPageSurfaces.push({
        route: charactersHref,
        ...getPublicSurfaceEligibility({ route: charactersHref })
      });
    }
  }

  for (const redirect of APPROVED_COMPATIBILITY_REDIRECTS) {
    writePageToOutputs(redirect.route, renderCompatibilityRedirect(site, redirect));
  }

  fs.writeFileSync(
    path.join(root, 'generated', 'story-master-presentation-report.json'),
    `${JSON.stringify({ scope: 'website-description-full-expansion', selections: storyMasterPresentationReport }, null, 2)}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(root, 'generated', 'story-master-character-book-index.json'), `${JSON.stringify({ records: Array.from(characterDiscovery, ([canonicalCharacterId, books]) => ({ canonicalCharacterId, books })) }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'generated', 'story-master-theme-book-index.json'), `${JSON.stringify({ records: Array.from(themeDiscovery.values()) }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'generated', 'companion-resource-character-index.json'), `${JSON.stringify({ records: Array.from(companionResourceCharacterIndex, ([canonicalCharacterId, resources]) => ({ canonicalCharacterId, resources })), unresolved: companionResourceCharacterUnresolved }, null, 2)}\n`, 'utf8');

  // Render themes.html after the book loop so the populated in-memory themeDiscovery is available.
  // (Rendering it in the page loop above would read a generated file that does not exist yet on a clean build.)
  const themesPageDefinition = pageDefinitions.find((page) => page.slug === 'themes');
  if (themesPageDefinition) {
    writePageToOutputsAndTrack('themes.html', renderThemesPage(themesPageDefinition, site, nav, config, getBannerForPage(themesPageDefinition, banners), libraryIndex, themeDiscovery));
  }

  for (const collectionKey of ['song', 'rhyme']) {
    const collection = FREEBIE_COLLECTIONS[collectionKey];
    const collectionRecords = freebieRecords.filter((record) => record.contentType === collectionKey);
    const collectionBanner = getBannerForPage({ slug: collection.indexRoute.replace(/\.html$/, '') }, banners);

    writePageToOutputs(
      collection.indexRoute,
      renderFreebieIndexPage(collection, collectionRecords, freebieRoutingById, site, nav, config, collectionBanner)
    );
    sitemapRoutes.add(collection.indexRoute);
    publicPageSurfaces.push({
      route: collection.indexRoute,
      ...getPublicSurfaceEligibility({ route: collection.indexRoute })
    });

    for (const record of collectionRecords) {
      const detailHref = getFreebieDetailHref(record);
      const discoveryRecord = freebieDiscoveryRecords.find((entry) => entry.canonicalId === record.canonicalId);
      writePageToOutputs(
        detailHref,
        renderFreebieDetailPage(
          record,
          freebieRoutingById.get(record.canonicalId) || null,
          site,
          nav,
          config,
          collectionBanner,
          discoveryRecord,
          charactersData.characters,
          entityIndex.entities
        )
      );
      sitemapRoutes.add(detailHref);
      // Legacy book URLs stay reachable as redirect stubs and are deliberately excluded from the sitemap.
      writePageToOutputs(getFreebieLegacyBookHref(record), renderFreebieMigrationStub(record, site));
    }
  }

  const allEntities = (entityIndex.entities || []).slice().sort((a, b) => {
    if (a.type === b.type) {
      return String(a.name || a.title || a.id).localeCompare(String(b.name || b.title || b.id));
    }
    return String(a.type).localeCompare(String(b.type));
  });
  const freebieEntityIds = new Set(freebieDiscoveryRecords
    .map((record) => String(record.canonicalId || '').toUpperCase()));
  const publicEntities = allEntities.filter((entity) => !(entity.type === 'book'
    && freebieEntityIds.has(String(entity.id || '').toUpperCase())));
  for (const entity of publicEntities) {
    const pagePath = entity.entityPageHref || getEntityPageHref(entity.type, entity.id, entity.name || entity.title || '');
    writePageToOutputs(
      pagePath,
      renderUniversalEntityPage(
        entity,
        entityIndex,
        entityGraph,
        site,
        nav,
        config,
        banners,
        freebiePageAssociationIndex,
        canonicalBookRouteRegistry
      )
    );
    if (getPublicSurfaceEligibility({ entity }).sitemap) sitemapRoutes.add(pagePath);
  }

  const publicSurfaceIndexPath = path.join(root, 'generated', 'public-surface-index.json');
  const publicSurfaces = new Map();
  for (const record of publicPageSurfaces) publicSurfaces.set(record.route, record);
  for (const record of publicContinuationSurfaces) publicSurfaces.set(record.route, record);
  for (const entity of allEntities) {
    const route = entity.entityPageHref || entity.href
      || getEntityPageHref(entity.type, entity.id, entity.name || entity.title || '');
    publicSurfaces.set(route, {
      route,
      ...getPublicSurfaceEligibility({ entity })
    });
  }
  for (const record of searchIndex.records) {
    if (record.type === 'song' || record.type === 'rhyme') {
      publicSurfaces.set(record.href, {
        route: record.href,
        ...getPublicSurfaceEligibility({ route: record.href })
      });
    }
  }
  const publicSurfaceIndex = { records: Array.from(publicSurfaces.values()) };
  fs.writeFileSync(publicSurfaceIndexPath, `${JSON.stringify(publicSurfaceIndex, null, 2)}\n`, 'utf8');

  for (const outputDir of outputDirs) {
    writePublicGeneratedArtifacts(outputDir, {
      searchIndex,
      entityIndex: publicEntityIndex,
      entityGraph: publicEntityGraph,
      discoveryIndex: publicDiscoveryIndex
    });
  }

  writePageToOutputs('sitemap.xml', buildSitemapXml(site, sitemapRoutes));
  finalizeSearchTitles(outputDirs, site);
  writeSitemapLastmod(outputDirs);

  console.log(`Generated ${indexedBooks.length} indexed book detail pages.`);
  console.log(`Generated ${publicEntities.length} universal entity pages (${allEntities.length - publicEntities.length} freebie Book profiles omitted).`);
  console.log(`Copied search index to build output from ${path.relative(root, searchIndexPath)}.`);
  console.log(`Merged book index saved to ${path.relative(root, mergedBookIndexPath)}.`);
  console.log(`Entity index saved to ${path.relative(root, entityIndexPath)}.`);
  console.log(`Entity graph saved to ${path.relative(root, entityGraphPath)}.`);

  console.log('Generated recovery site in build-recovery/');
}

buildSite().catch((error) => {
  console.error(`Site generation failed: ${error.message}`);
  process.exitCode = 1;
});
