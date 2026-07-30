import http from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOverpassQuery,
  normalizeOsmElement
} from './js/services/location-service.js';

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
    'https://overpass.kumi.systems/api/interpreter'
  ];
  const settled = await Promise.allSettled(endpoints.map(endpoint => fetchJson(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body
  }, 25000)));
  const resources = settled
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value.elements || [])
    .map(element => normalizeOsmElement(element, { lat, lng }));
  if (!resources.length && settled.every(result => result.status === 'rejected')) {
    throw new Error('All community-data providers are unavailable');
  }
  return resources;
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
    weeklyHours: {},
    hours: (place.regularOpeningHours?.weekdayDescriptions || []).join('; '),
    source: 'Google Places',
    sourceUrls: [place.googleMapsUri].filter(Boolean),
    availabilityStatus: place.regularOpeningHours ? 'Schedule published' : 'Schedule uncertain',
    verificationStatus: 'Provider listing — confirm with organization',
    dateDiscovered: new Date().toISOString(),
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
  if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng)) throw new Error('Invalid coordinates');
  const areaKey = `resources:${lat.toFixed(4)}:${lng.toFixed(4)}:${radius}:all`;
  const savedArea = cached(areaKey);
  let osm = savedArea?.resources || [];
  if (!osm.length) {
    osm = await overpassResources(lat, lng, radius);
    remember(areaKey, { resources: osm, providers: ['OpenStreetMap'] });
  }
  const googleKey = `google:${lat.toFixed(4)}:${lng.toFixed(4)}:${radius}:${category}`;
  const savedGoogle = cached(googleKey);
  let google = savedGoogle?.resources || [];
  if (!savedGoogle && process.env.GOOGLE_MAPS_API_KEY?.trim()) {
    google = await googleResources(lat, lng, radius, category, locationLabel).catch(() => []);
    remember(googleKey, { resources: google });
  }
  const resources = [...new Map([...osm, ...google].map(item => [item.id, item])).values()];
  if (!resources.length) throw new Error('No search provider returned usable results');
  return {
    resources,
    providers: [
      ...(osm.length ? ['OpenStreetMap'] : []),
      ...(google.length ? ['Google Places'] : [])
    ],
    cached: Boolean(savedArea)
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
    await serveStatic(url, response);
  } catch (error) {
    json(response, 502, { error: error.message || 'Search provider unavailable' });
  }
});

server.listen(port, () => {
  console.log(`BridgeAid is running at http://localhost:${port}`);
  console.log(`Google Places: ${process.env.GOOGLE_MAPS_API_KEY ? 'enabled' : 'not configured'}`);
});
