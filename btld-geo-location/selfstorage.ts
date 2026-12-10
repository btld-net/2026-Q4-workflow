import 'dotenv/config';
import { ApifyClient } from 'apify-client';
import { getDistance } from 'geolib';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { sortBy, uniqBy } from 'es-toolkit';

/*
 curl -G "https://nominatim.openstreetmap.org/search" \
  -H "User-Agent: self-storage-scraper/1.0" \
  --data-urlencode "format=json" \
  --data-urlencode "countrycodes=de" \
  --data-urlencode "q=Himmelgeister Strasse 66c, 40225, Dusseldorf"
*/

const FILE = 'selfstorage.yaml';
const ORIGIN = { lat: 51.200841, lng: 6.782714 }; // Himmelgeister Strasse, Düsseldorf

const LIMIT_PER_SEARCH = 500;
const LIMIT_USD = 2;
const LIMIT_RADIUS = 100;

const KEYWORDS = [
  'Self-Storage-Anlage', // Exact German Google Maps category (catches ~80% alone)
  'Mietlager', // Catches traditional German sites that don't use English phrasing
  'Lagerraum mieten', // Catches local operators & business parks tagged under broader categories
  'Lagercontainer mieten', // Catches drive-up container parks (common in NRW industrial zones)
];

if (!existsSync(FILE)) {
  const client = new ApifyClient({ token: process.env.APIFY_TOKEN });
  const run = await client.actor('nwua9Gu5YrADL7ZDj').call(
    {
      searchStringsArray: KEYWORDS,
      language: 'de',
      maxCrawledPlacesPerSearch: LIMIT_PER_SEARCH,
      skipClosedPlaces: true,
      customGeolocation: { type: 'Point', coordinates: [ORIGIN.lng, ORIGIN.lat], radiusKm: LIMIT_RADIUS },
    },
    { maxTotalChargeUsd: LIMIT_USD },
  );

  const { items } = await client.dataset(run.defaultDatasetId).listItems();

  const results = items
    .filter((p) => p.location)
    .map((p: any) => ({
      title: p.title,
      imageUrl: p.imageUrl,
      address: p.address,
      location: p.location,
      street: p.street,
      neighborhood: p.neighborhood,
      postalCode: p.postalCode,
      city: p.city,
      countryCode: p.countryCode,
      url: p.url,
      website: p.website,
      phone: p.phone,
      totalScore: p.totalScore,
      reviewsCount: p.reviewsCount,
      reviewsDistribution: p.reviewsDistribution,
      openingHours: p.openingHours,
      additionalOpeningHours: p.additionalOpeningHours,
      distance: +(getDistance(ORIGIN, p.location!) / 1000).toFixed(2),
    }));

  const merged = uniqBy(sortBy(results, [(p) => p.distance]), (p) => p.url);
  writeFileSync(FILE, stringify(merged, { blockQuote: 'literal' }));
}
