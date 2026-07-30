import http from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOverpassQuery,
  normalizeOsmElement
} from './js/services/location-service.js';
import { verifyResourceSchedule } from './js/services/schedule-verification-service.js';

const root = fileURLToPath(new URL('.', import.meta.url));
try {
  const envText = await readFile(resolve(root, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {
  // Local API keys are optional.
}
const port = Number(process.env.PORT) || 8080;
const cache = new Map();
const CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const cachePath = resolve(root, '.bridgeaid-search-cache.json');
let cacheWriteTimer = null;
const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

try {
  const stored = JSON.parse(await readFile(cachePath, 'utf8'));
  for (const [key, entry] of Object.entries(stored)) {
    if (entry?.savedAt && Date.now() - entry.savedAt <= CACHE_MS) cache.set(key, entry);
  }
} catch {
  // The persistent search cache is created after the first successful search.
}

function persistCacheSoon() {
  if (cacheWriteTimer) return;
  cacheWriteTimer = setTimeout(async () => {
    cacheWriteTimer = null;
    const temporary = `${cachePath}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(Object.fromEntries(cache)), 'utf8');
      await rename(temporary, cachePath);
    } catch (error) {
      console.warn(`Search cache could not be persisted: ${error.message}`);
    }
  }, 100);
  cacheWriteTimer.unref?.();
}

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(body));
}

function cached(key) {
  const entry = cache.get(key);
  if (!entry || Date.now() - entry.savedAt > CACHE_MS) return null;
  return entry.value;
}

function remember(key, value) {
  cache.set(key, { savedAt: Date.now(), value });
  persistCacheSoon();
  return value;
}

async function fetchJson(url, options = {}, timeout = 15000) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeout),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'BridgeAid/1.0 community-resource-search',
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error(`Provider returned ${response.status}`);
  return response.json();
}

async function geocode(query) {
  const key = `geocode:${query.toLowerCase()}`;
  const existing = cached(key);
  if (existing) return existing;
  try {
    const photon = await fetchJson(
      `https://photon.komoot.io/api/?limit=5&lang=en&bbox=-179.2,18.9,-66.4,71.6&q=${encodeURIComponent(query)}`,
      {},
      8000
    );
    const feature = (photon.features || []).find(item =>
      String(item.properties?.countrycode || '').toUpperCase() === 'US');
    if (feature) {
      const properties = feature.properties || {};
      return remember(key, {
        lat: Number(feature.geometry.coordinates[1]),
        lng: Number(feature.geometry.coordinates[0]),
        label: [...new Set([
          properties.name,
          properties.city || properties.district || properties.county,
          properties.state,
          properties.postcode,
          'USA'
        ].filter(Boolean))].join(', ')
      });
    }
  } catch {
    // Continue to the second provider.
  }
  const results = await fetchJson(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=us&limit=5&addressdetails=1&q=${encodeURIComponent(query)}`,
    {},
    10000
  );
  if (!results.length) throw new Error('Location not found');
  return remember(key, {
    lat: Number(results[0].lat),
    lng: Number(results[0].lon),
    label: results[0].display_name
  });
}

async function overpassResources(lat, lng, radius) {
  const query = buildOverpassQuery(lat, lng, radius);
  const body = `data=${encodeURIComponent(query)}`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.nchc.org.tw/api/interpreter'
  ];
  const settled = await Promise.allSettled(endpoints.map(endpoint => fetchJson(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body
  }, 9000)));
  const resources = settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value.elements || [])
    .map(element => normalizeOsmElement(element, { lat, lng }));
  if (!resources.length && settled.every(result => result.status === 'rejected')) {
    throw new Error('All community-data providers are unavailable');
  }
  return resources;
}

function distanceMiles(origin, lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return Math.round((6371 * 0.621371 * 2 * Math.asin(Math.sqrt(
    Math.sin((lat - origin.lat) * Math.PI / 360) ** 2
    + Math.cos(origin.lat * Math.PI / 180) * Math.cos(lat * Math.PI / 180)
    * Math.sin((lng - origin.lng) * Math.PI / 360) ** 2
  ))) * 10) / 10;
}

async function nominatimResourceFallback(location, point, category, radiusMiles = 15) {
  const terms = {
    food: ['food pantry', 'food bank', 'free meals'],
    shelter: ['homeless shelter', 'emergency housing'],
    health: ['community health center', 'free clinic'],
    mental: ['mental health clinic', 'counseling center'],
    legal: ['legal aid', 'immigration services'],
    benefits: ['benefits assistance', 'social services'],
    jobs: ['workforce center', 'employment assistance'],
    family: ['family services', 'community center']
  }[category] || ['community services', 'social services', 'community center'];
  const settled = await Promise.allSettled(terms.map(term => fetchJson(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=us&limit=8&addressdetails=1&namedetails=1&extratags=1&q=${encodeURIComponent(`${term}, ${location}`)}`,
    {},
    8000
  )));
  const seen = new Set();
  return settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value || [])
    .map(item => {
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      const name = String(item.namedetails?.name || item.name || item.display_name?.split(',')[0] || '').trim();
      const distance = distanceMiles(point, lat, lng);
      const website = item.extratags?.website || item.extratags?.['contact:website'] || '';
      const phone = item.extratags?.phone || item.extratags?.['contact:phone'] || '';
      const hours = item.extratags?.opening_hours || '';
      return {
        id: `nominatim-${item.osm_type}-${item.osm_id}`,
        name,
        category: category === 'all' ? 'family' : category,
        scope: 'location',
        services: [category === 'all' ? 'family' : category],
        lat,
        lng,
        address: item.display_name || '',
        city: item.address?.city || item.address?.town || item.address?.village || '',
        state: item.address?.state || '',
        zip: item.address?.postcode || '',
        phone,
        website,
        hours,
        weeklyHours: null,
        description: item.extratags?.description || '',
        distance,
        source: 'OpenStreetMap place search',
        sourceUrls: [`https://www.openstreetmap.org/${item.osm_type}/${item.osm_id}`],
        availabilityStatus: hours ? 'Schedule published' : 'Schedule uncertain',
        eligibilityStatus: 'varies',
        eligibilityResearchStatus: 'pending',
        verificationStatus: 'Community-sourced — confirm with organization',
        confidence: website && phone ? 0.7 : 0.45,
        dateDiscovered: new Date().toISOString(),
        discoveryStatus: 'verification_pending',
        verificationPeriodDays: 1
      };
    })
    .filter(item => item.name)
    .filter(item => item.distance == null || item.distance <= radiusMiles * 1.35)
    .filter(item => {
      const key = item.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999))
    .slice(0, 30);
}

async function photonResourceFallback(location, point, category, radiusMiles = 15) {
  const terms = {
    food: ['food pantry', 'food bank'],
    shelter: ['homeless shelter', 'emergency housing'],
    health: ['community health center', 'free clinic'],
    mental: ['mental health clinic', 'counseling center'],
    legal: ['legal aid', 'immigration services'],
    benefits: ['benefits assistance', 'social services'],
    jobs: ['workforce center', 'employment assistance'],
    family: ['family services', 'community center']
  }[category] || ['community services', 'social services'];
  const settled = await Promise.allSettled(terms.map(term => fetchJson(
    `https://photon.komoot.io/api/?limit=12&lang=en&bbox=-179.2,18.9,-66.4,71.6&q=${encodeURIComponent(`${term}, ${location}`)}`,
    {},
    8000
  )));
  const seen = new Set();
  return settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value?.features || [])
    .map(feature => {
      const properties = feature.properties || {};
      const coordinates = feature.geometry?.coordinates || [];
      const lng = Number(coordinates[0]);
      const lat = Number(coordinates[1]);
      const name = String(properties.name || properties.osm_value || '').trim();
      const distance = distanceMiles(point, lat, lng);
      const street = [properties.housenumber, properties.street].filter(Boolean).join(' ');
      return {
        id: `photon-${properties.osm_type || 'place'}-${properties.osm_id || `${lat}-${lng}`}`,
        name,
        category: category === 'all' ? 'family' : category,
        scope: 'location',
        services: [category === 'all' ? 'family' : category],
        lat,
        lng,
        address: [street, properties.city || properties.district || properties.county, properties.state, properties.postcode].filter(Boolean).join(', '),
        city: properties.city || properties.district || '',
        state: properties.state || '',
        zip: properties.postcode || '',
        phone: '',
        website: '',
        hours: '',
        weeklyHours: null,
        description: '',
        distance,
        source: 'OpenStreetMap place search',
        sourceUrls: [`https://www.openstreetmap.org/search?query=${encodeURIComponent(`${name}, ${location}`)}`],
        availabilityStatus: 'Schedule uncertain',
        eligibilityStatus: 'varies',
        eligibilityResearchStatus: 'pending',
        verificationStatus: 'Community-sourced — confirm with organization',
        confidence: 0.42,
        dateDiscovered: new Date().toISOString(),
        discoveryStatus: 'verification_pending',
        verificationPeriodDays: 1
      };
    })
    .filter(item => item.name)
    .filter(item => item.distance == null || item.distance <= radiusMiles * 1.35)
    .filter(item => {
      const key = item.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999))
    .slice(0, 30);
}

async function nominatimVolunteerFallback(location, point, category, radiusMiles = 15) {
  const queries = category === 'foodBank'
    ? ['food bank']
    : category === 'meals'
      ? ['homeless shelter', 'community center']
      : category === 'foodRescue'
        ? ['food bank', 'food rescue']
        : ['food bank', 'community center', 'homeless shelter'];
  const settled = await Promise.allSettled(queries.map(term => fetchJson(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=us&limit=8&addressdetails=1&extratags=1&q=${encodeURIComponent(`${term}, ${location}`)}`,
    {},
    9000
  )));
  const seen = new Set();
  return settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value || [])
    .map(item => {
      const name = String(item.namedetails?.name || item.name || item.display_name?.split(',')[0] || '').trim();
      const typeText = `${item.type || ''} ${item.category || ''} ${item.display_name || ''}`.toLowerCase();
      const itemCategory = /food_bank|food bank|food rescue/.test(typeText)
        ? 'foodBank'
        : /shelter|community.centre|community center/.test(typeText) ? 'meals' : 'all';
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      return {
        id: `volunteer-nominatim-${item.osm_type}-${item.osm_id}`,
        name,
        category: itemCategory,
        address: item.display_name || '',
        email: item.extratags?.email || item.extratags?.['contact:email'] || '',
        phone: item.extratags?.phone || item.extratags?.['contact:phone'] || '',
        website: item.extratags?.website || item.extratags?.['contact:website'] || '',
        description: '',
        distance: distanceMiles(point, lat, lng),
        sourceUrl: `https://www.openstreetmap.org/${item.osm_type}/${item.osm_id}`
      };
    })
    .filter(item => item.name)
    .filter(item => item.distance == null || item.distance <= radiusMiles * 1.25)
    .filter(item => {
      const key = item.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999))
    .slice(0, 30);
}

async function volunteerOrganizationSearch(url) {
  const location = String(url.searchParams.get('location') || '').trim();
  const category = String(url.searchParams.get('category') || 'all');
  if (!location) throw new Error('Location is required');
  const point = await geocode(location);
  const radiusMiles = Math.min(25, Math.max(5, Number(url.searchParams.get('radius')) || 15));
  const cacheKey = `volunteer:v2:${point.lat.toFixed(3)}:${point.lng.toFixed(3)}:${radiusMiles}:${category}`;
  const saved = cached(cacheKey);
  if (saved) return { ...saved, cached: true };
  const meters = Math.round(radiusMiles * 1609.344);
  const query = `[out:json][timeout:12];(nwr(around:${meters},${point.lat},${point.lng})[office=ngo];nwr(around:${meters},${point.lat},${point.lng})[amenity=food_bank];nwr(around:${meters},${point.lat},${point.lng})[amenity=community_centre];nwr(around:${meters},${point.lat},${point.lng})[amenity=social_facility];nwr(around:${meters},${point.lat},${point.lng})[social_facility];);out center tags;`;
  const body = `data=${encodeURIComponent(query)}`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.nchc.org.tw/api/interpreter'
  ];
  const winner = await Promise.any([
    ...endpoints.map(async endpoint => {
      const payload = await fetchJson(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      }, 14000);
      if (!Array.isArray(payload.elements) || !payload.elements.length) throw new Error('Invalid volunteer search response');
      return { elements: payload.elements };
    }),
    nominatimVolunteerFallback(location, point, category, radiusMiles).then(organizations => {
      if (!organizations.length) throw new Error('No fallback volunteer organizations');
      return { organizations };
    })
  ]).catch(() => {
    throw new Error('Volunteer search providers are unavailable');
  });
  if (winner.organizations) {
    return remember(cacheKey, {
      location: point.label,
      organizations: winner.organizations,
      providers: ['OpenStreetMap place search'],
      checkedAt: new Date().toISOString()
    });
  }
  const elements = winner.elements;
  const seen = new Set();
  const organizations = elements
    .map(element => {
      const tags = element.tags || {};
      const center = element.center || element;
      const lat = Number(center.lat);
      const lng = Number(center.lon);
      const name = String(tags.name || tags.operator || '').trim();
      const text = [name, tags.description, tags.amenity, tags.social_facility, tags.office].filter(Boolean).join(' ').toLowerCase();
      const itemCategory = tags.amenity === 'food_bank' || /food|hunger|meal|pantry/.test(text)
        ? 'foodBank'
        : /shelter|homeless|housing|social_facility/.test(text) ? 'meals' : 'all';
      const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
      return {
        id: `volunteer-osm-${element.type}-${element.id}`,
        name,
        category: itemCategory,
        address: [street, tags['addr:city'] || tags['addr:place'], tags['addr:state'], tags['addr:postcode']].filter(Boolean).join(', '),
        email: tags.email || tags['contact:email'] || '',
        phone: tags.phone || tags['contact:phone'] || '',
        website: tags.website || tags['contact:website'] || '',
        description: tags.description || tags.operator || '',
        distance: distanceMiles(point, lat, lng),
        sourceUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`
      };
    })
    .filter(item => item.name)
    .filter(item => category === 'all' || item.category === category)
    .filter(item => {
      const key = item.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999))
    .slice(0, 30);
  const fallbackOrganizations = organizations.length
    ? []
    : await Promise.allSettled([
      nominatimVolunteerFallback(location, point, category, radiusMiles),
      photonResourceFallback(location, point, category === 'foodBank' ? 'food' : 'family', radiusMiles)
    ]).then(results => [...new Map(results
      .filter(result => result.status === 'fulfilled')
      .flatMap(result => result.value)
      .map(item => [item.id, {
        id: item.id,
        name: item.name,
        category: category === 'foodBank' ? 'foodBank' : category === 'meals' ? 'meals' : 'all',
        address: item.address,
        email: item.email || '',
        phone: item.phone || '',
        website: item.website || '',
        description: item.description || '',
        distance: item.distance,
        sourceUrl: item.sourceUrl || item.sourceUrls?.[0] || ''
      }])).values()].slice(0, 30));
  return remember(cacheKey, {
    location: point.label,
    organizations: organizations.length ? organizations : fallbackOrganizations,
    providers: organizations.length ? ['OpenStreetMap'] : ['OpenStreetMap place search'],
    checkedAt: new Date().toISOString()
  });
}

function googleCategoryQuery(category) {
  return {
    food: 'food pantry OR food bank OR free meals',
    shelter: 'homeless shelter OR emergency housing',
    health: 'free clinic OR community health center',
    mental: 'community mental health services',
    legal: 'free legal aid',
    benefits: 'public benefits assistance',
    family: 'community assistance nonprofit'
  }[category] || 'community assistance nonprofit';
}

const GOOGLE_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function googleWeeklyHours(periods = []) {
  const weekly = Object.fromEntries(GOOGLE_DAYS.map(day => [day, []]));
  for (const period of periods) {
    const open = period?.open;
    if (!open || !Number.isInteger(open.day)) continue;
    const close = period.close;
    weekly[GOOGLE_DAYS[open.day]].push({
      open: `${String(open.hour || 0).padStart(2, '0')}:${String(open.minute || 0).padStart(2, '0')}`,
      close: close
        ? `${String(close.hour || 0).padStart(2, '0')}:${String(close.minute || 0).padStart(2, '0')}`
        : '24:00'
    });
  }
  return periods.length ? weekly : null;
}

async function googleResources(lat, lng, radius, category, locationLabel) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
  if (!apiKey) return [];
  const data = await fetchJson('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': [
        'places.id',
        'places.displayName',
        'places.formattedAddress',
        'places.location',
        'places.nationalPhoneNumber',
        'places.websiteUri',
        'places.googleMapsUri',
        'places.businessStatus',
        'places.timeZone',
        'places.currentOpeningHours',
        'places.regularOpeningHours'
      ].join(',')
    },
    body: JSON.stringify({
      textQuery: `${googleCategoryQuery(category)} near ${locationLabel}`,
      maxResultCount: 20,
      locationBias: {
        circle: {
          center: { latitude: lat, longitude: lng },
          radius: Math.min(50000, Math.max(1609, radius * 1609.344))
        }
      }
    })
  }, 15000);
  const checkedAt = new Date().toISOString();
  return (data.places || []).map(place => ({
    id: `google-${place.id}`,
    name: place.displayName?.text || 'Community resource',
    category,
    services: [category],
    scope: 'location',
    address: place.formattedAddress || '',
    lat: place.location?.latitude,
    lng: place.location?.longitude,
    phone: place.nationalPhoneNumber || '',
    website: place.websiteUri || place.googleMapsUri || '',
    googleMapsUrl: place.googleMapsUri || '',
    weeklyHours: googleWeeklyHours(place.currentOpeningHours?.periods || place.regularOpeningHours?.periods || []),
    hours: (place.currentOpeningHours?.weekdayDescriptions || place.regularOpeningHours?.weekdayDescriptions || []).join('; '),
    providerOpenNow: typeof place.currentOpeningHours?.openNow === 'boolean'
      ? place.currentOpeningHours.openNow
      : null,
    nextOpenTime: place.currentOpeningHours?.nextOpenTime || '',
    nextCloseTime: place.currentOpeningHours?.nextCloseTime || '',
    timeZone: place.timeZone?.id || place.timeZone || '',
    temporaryClosure: place.businessStatus === 'CLOSED_TEMPORARILY',
    source: 'Google Places',
    sourceUrls: [place.googleMapsUri].filter(Boolean),
    availabilityStatus: place.currentOpeningHours ? 'Current schedule published' : 'Schedule uncertain',
    verificationStatus: 'Live Google Places listing — confirm with organization',
    scheduleVerificationStatus: place.currentOpeningHours ? 'live_provider_check' : 'hours_not_listed',
    scheduleLastVerified: checkedAt,
    hoursLastVerified: checkedAt,
    dateDiscovered: checkedAt,
    verificationPeriodDays: 1,
    confidence: 0.72
  }));
}

async function resourceSearch(url) {
  const rawLat = Number(url.searchParams.get('lat'));
  const rawLng = Number(url.searchParams.get('lng'));
  // Search providers receive only an approximate area, never device-level GPS precision.
  const lat = Math.round(rawLat * 100) / 100;
  const lng = Math.round(rawLng * 100) / 100;
  const radius = Math.min(25, Math.max(1, Number(url.searchParams.get('radius')) || 5));
  const category = String(url.searchParams.get('category') || 'all');
  const locationLabel = String(url.searchParams.get('location') || `${lat},${lng}`);
  const forceFresh = url.searchParams.get('fresh') === '1';
  if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng)) throw new Error('Invalid coordinates');
  const areaKey = `resources:${lat.toFixed(4)}:${lng.toFixed(4)}:${radius}:all`;
  const savedArea = cached(areaKey);
  const usableSavedArea = forceFresh ? null : savedArea;
  let osm = usableSavedArea?.resources || [];
  const targetedKey = `resources-targeted:v3:${lat.toFixed(4)}:${lng.toFixed(4)}:${radius}:${category}`;
  const savedTargeted = forceFresh ? null : cached(targetedKey);
  let targeted = savedTargeted?.resources || [];
  const osmTask = osm.length
    ? Promise.resolve(osm)
    : overpassResources(lat, lng, radius).then(resources => {
      osm = resources;
      remember(areaKey, { resources, providers: ['OpenStreetMap'] });
      return resources;
    });
  const targetedTask = targeted.length
    ? Promise.resolve(targeted)
    : Promise.any([
      nominatimResourceFallback(locationLabel, { lat, lng }, category, radius),
      photonResourceFallback(locationLabel, { lat, lng }, category, radius)
    ].map(task => task.then(resources => {
      if (!resources.length) throw new Error('No targeted resources');
      return resources;
    }))).then(resources => {
      targeted = resources;
      remember(targetedKey, { resources, providers: ['OpenStreetMap place search'] });
      return resources;
    });
  const relevant = resources => category === 'all'
    ? resources.length > 0
    : resources.some(resource => resource.category === category || resource.services?.includes(category));
  if (!relevant(osm) && !targeted.length) {
    await Promise.any([
      osmTask.then(resources => {
        if (!relevant(resources)) throw new Error('No matching area resources');
        return resources;
      }),
      targetedTask
    ]).catch(() => {
      throw new Error('All community-data providers are unavailable');
    });
  } else {
    // Populate the missing cache without delaying an already useful result.
    void osmTask.catch(() => {});
    void targetedTask.catch(() => {});
  }
  const googleKey = `google:${lat.toFixed(4)}:${lng.toFixed(4)}:${radius}:${category}`;
  const savedGoogle = cached(googleKey);
  const usableSavedGoogle = forceFresh ? null : savedGoogle;
  let google = usableSavedGoogle?.resources || [];
  if (!usableSavedGoogle && process.env.GOOGLE_MAPS_API_KEY?.trim()) {
    google = await googleResources(lat, lng, radius, category, locationLabel).catch(() => []);
    remember(googleKey, { resources: google });
  }
  const resources = [...new Map([...osm, ...targeted, ...google].map(item => [item.id, item])).values()];
  if (!resources.length) throw new Error('No search provider returned usable results');
  return {
    resources,
    providers: [
      ...(osm.length ? ['OpenStreetMap'] : []),
      ...(targeted.length ? ['OpenStreetMap place search'] : []),
      ...(google.length ? ['Google Places'] : [])
    ],
    cached: Boolean(usableSavedArea),
    liveCheckedAt: new Date().toISOString(),
    hoursProvider: google.length ? 'Google Places currentOpeningHours' : 'OpenStreetMap published opening_hours'
  };
}

async function routeDistance(url) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
  if (!apiKey) throw new Error('Google Routes API is not configured');
  const values = ['originLat', 'originLng', 'destinationLat', 'destinationLng']
    .map(name => Number(url.searchParams.get(name)));
  if (!values.every(Number.isFinite)) throw new Error('Valid route coordinates are required');
  const mode = String(url.searchParams.get('mode') || 'WALK').toUpperCase();
  const travelMode = ['DRIVE', 'WALK', 'BICYCLE', 'TRANSIT'].includes(mode) ? mode : 'WALK';
  const [originLat, originLng, destinationLat, destinationLng] = values;
  const data = await fetchJson('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration'
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: originLat, longitude: originLng } } },
      destination: { location: { latLng: { latitude: destinationLat, longitude: destinationLng } } },
      travelMode,
      languageCode: 'en-US',
      units: 'METRIC'
    })
  }, 15000);
  const route = data.routes?.[0];
  if (!route?.distanceMeters) throw new Error('No route was returned');
  return { distanceMeters: route.distanceMeters, duration: route.duration || '', provider: 'Google Routes', checkedAt: new Date().toISOString() };
}

function publicVerificationUrl(value) {
  const target = new URL(value);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only public web sources can be checked');
  const host = target.hostname.toLowerCase();
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1'
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    throw new Error('Private network sources are not allowed');
  }
  return target.href;
}

async function verifyHours(url) {
  const target = publicVerificationUrl(String(url.searchParams.get('url') || ''));
  const checked = await verifyResourceSchedule({
    id: `live-${target}`,
    name: 'Live source check',
    sourceUrls: [target]
  }, fetch, new Date(), { force: true, skipLocal: true });
  return {
    hours: checked.hours || '',
    weeklyHours: checked.weeklyHours || null,
    scheduleVerificationStatus: checked.scheduleVerificationStatus,
    scheduleSourceUrl: checked.scheduleSourceUrl || target,
    scheduleLastVerified: checked.scheduleLastVerified,
    hoursLastVerified: checked.hoursLastVerified || '',
    scheduleVerificationAttempts: checked.scheduleVerificationAttempts || []
  };
}

async function serveStatic(requestUrl, response) {
  const pathname = decodeURIComponent(requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname);
  const path = resolve(root, `.${pathname}`);
  if (!path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }
  try {
    const content = await readFile(path);
    response.writeHead(200, {
      'Content-Type': MIME[extname(path)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end('Not found');
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  try {
    if (request.method === 'GET' && url.pathname === '/api/health') {
      json(response, 200, {
        ok: true,
        googlePlacesConfigured: Boolean(process.env.GOOGLE_MAPS_API_KEY?.trim())
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/geocode') {
      const query = String(url.searchParams.get('q') || '').trim();
      if (!query) return json(response, 400, { error: 'Location is required' });
      json(response, 200, await geocode(query));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/resources') {
      json(response, 200, await resourceSearch(url));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/volunteer-organizations') {
      json(response, 200, await volunteerOrganizationSearch(url));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/route') {
      json(response, 200, await routeDistance(url));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/verify-hours') {
      json(response, 200, await verifyHours(url));
      return;
    }
    await serveStatic(url, response);
  } catch (error) {
    json(response, 502, { error: error.message || 'Search provider unavailable' });
  }
});

server.listen(port, () => {
  console.log(`BridgeAid is running at http://localhost:${port}`);
  console.log(`Google Places: ${process.env.GOOGLE_MAPS_API_KEY ? 'enabled' : 'not configured'}`);
});
