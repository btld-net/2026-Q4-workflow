import 'dotenv/config';
import { ApifyClient } from 'apify-client';
import { getDistance } from 'geolib';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { sortBy, uniqBy, sum } from 'es-toolkit';
import ky from 'ky';
import OpenAI from 'openai';
import type { RunnableToolFunction } from 'openai/lib/RunnableFunction';
import pLimit from 'p-limit';

/*
 curl -G "https://nominatim.openstreetmap.org/search" \
  -H "User-Agent: self-storage-scraper/1.0" \
  --data-urlencode "format=json" \
  --data-urlencode "countrycodes=de" \
  --data-urlencode "q=Himmelgeister Strasse 66c, 40225, Dusseldorf"
*/

const FILE = 'selfstorage.yaml';
const MODEL = 'google/gemini-2.5-flash-lite';

const GOOGLE_MAPS_OPTIONS = {
  origin: { lat: 51.200841, lng: 6.782714 }, // Himmelgeister Strasse, Düsseldorf
  limitPerSearch: 500,
  limitUsd: 2,
  limitRadius: 100,
  keywords: [
    'Self-Storage-Anlage', // Exact German Google Maps category (catches ~80% alone)
    'Mietlager', // Catches traditional German sites that don't use English phrasing
    'Lagerraum mieten', // Catches local operators & business parks tagged under broader categories
    'Lagercontainer mieten', // Catches drive-up container parks (common in NRW industrial zones)
  ],
};

const SEARCH_DEFAULTS = {
  gl: 'de', // geolocation / country
  hl: 'de', // host language
  num: 5,
  page: 1,
};
const FETCH_MAX_CHARS = 20_000;

const costs = { apify: 0, openrouter: 0, serper: 0 };
const total = () => `[Costs] total: $${sum(Object.values(costs)).toFixed(3)}`;

if (!existsSync(FILE)) {
  const client = new ApifyClient({ token: process.env.APIFY_TOKEN });
  const result = await callGoogleMaps(client, GOOGLE_MAPS_OPTIONS);
  writeFileSync(FILE, stringify(result, { blockQuote: 'literal' }));
  console.log(total());
}

const openrouter = new OpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});

const content: Record<string, any>[] = parse(readFileSync(FILE, 'utf8'));
const limit = pLimit(10);

const limited = (entry: Record<string, any>) =>
  limit(async () => {
    if (entry.scrapePrices) return;
    console.log(`\n\n=== ${entry.title} (${entry.city ?? entry.address}) ===`);
    entry.scrapePrices = await callModelScrapePrices(entry);
    writeFileSync(FILE, stringify(content, { blockQuote: 'literal' }));
    console.log(total());
  });

await Promise.all(content.map(limited));

async function callGoogleMaps(client: ApifyClient, options: typeof GOOGLE_MAPS_OPTIONS) {
  const run = await client.actor('nwua9Gu5YrADL7ZDj').call(
    {
      searchStringsArray: options.keywords,
      language: 'de',
      maxCrawledPlacesPerSearch: options.limitPerSearch,
      skipClosedPlaces: true,
      customGeolocation: {
        type: 'Point',
        coordinates: [options.origin.lng, options.origin.lat],
        radiusKm: options.limitRadius,
      },
    },
    { maxTotalChargeUsd: options.limitUsd },
  );

  costs.apify += run.usageTotalUsd ?? 0;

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
      distance: +(getDistance(options.origin, p.location!) / 1000).toFixed(2),
    }));

  return uniqBy(sortBy(results, [(p) => p.distance]), (p) => p.url);
}

async function callModelScrapePrices(entry: Record<string, any>) {
  const TOOL_SEARCH: RunnableToolFunction<{ q: string } & Partial<typeof SEARCH_DEFAULTS>> = {
    type: 'function',
    function: {
      name: 'search_pages',
      description: 'Search Google for web pages',
      parse: JSON.parse,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          q: {
            type: 'string',
            description: 'Google search query keywords (supports operators like site: or "exact phrase")',
          },
          gl: {
            type: 'string',
            description: `2-letter country code, e.g. "de", "us", "gb" (default: "${SEARCH_DEFAULTS.gl}")`,
          },
          hl: {
            type: 'string',
            description: `2-letter language code, e.g. "de", "en" (default: "${SEARCH_DEFAULTS.hl}")`,
          },
          num: {
            type: 'integer',
            description: `Results per page, 1–10 (default: ${SEARCH_DEFAULTS.num})`,
          },
          page: {
            type: 'integer',
            description: `1-based page number (default: ${SEARCH_DEFAULTS.page})`,
          },
        },
        required: ['q'],
      },
      function: (json) => {
        costs.serper += 0.001; // ~$1 / 1,000 searches
        return ky
          .post('https://google.serper.dev/search', {
            headers: { 'X-API-KEY': process.env.SERPER_API_KEY },
            json: { ...SEARCH_DEFAULTS, ...json },
            timeout: 15_000,
          })
          .json<{ organic?: { title?: string; link?: string; snippet?: string }[] }>()
          .catch((err) => `Error: ${err.message}`);
      },
    },
  };

  const TOOL_FETCH: RunnableToolFunction<{ url: string; maxChars?: number }> = {
    type: 'function',
    function: {
      name: 'fetch_page',
      description: 'Fetch and extract readable Markdown text from a URL',
      parse: JSON.parse,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: {
            type: 'string',
            description: 'Full HTTP/HTTPS URL to read (e.g. from search_pages result link)',
          },
          maxChars: {
            type: 'integer',
            description: `Max characters to return before truncating (default: ${FETCH_MAX_CHARS})`,
          },
        },
        required: ['url'],
      },
      function: ({ url, maxChars }) =>
        ky
          .get(`https://r.jina.ai/${url}`, {
            timeout: 30_000,
            retry: 3,
            headers: { Authorization: `Bearer ${process.env.JINA_API_KEY}` },
          })
          .text()
          .then((text) => text.slice(0, maxChars ?? FETCH_MAX_CHARS))
          .catch((err) => `Error: ${err.message}`),
    },
  };

  function parseJsonLoose<T>(raw: string): T {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    return JSON.parse(raw.slice(start, end + 1)) as T;
  }

  try {
    const runner = openrouter.chat.completions
      .runTools({
        model: MODEL,
        stream: true,
        tools: [TOOL_SEARCH, TOOL_FETCH],
        messages: [
          {
            role: 'system',
            content: `
              Find self-storage unit sizes and monthly EUR prices for this location.
              Fetch the website first; use search_pages if needed.
              End with a single JSON object: {"prices":[{"size":"...","price":"...","comment":"..."}],"note":"..."}
              using strings for size (e.g. "2 m²" or "10 m³"),
              price (e.g. "49 €/Monat" or "auf Anfrage"),
              and comment (promos, conditions, availability, or notes).
              If no prices are found, return {"prices":[],"note":"short reason why"}.
              Explicitly warn in "comment" and "note" if prices are temporary "Lockangebote" (e.g. "1 € ersten Monat", 
              "50% Rabatt") that increase significantly afterward, and include the regular price if available.
            `,
          },
          {
            role: 'user',
            content: JSON.stringify({
              title: entry.title,
              address: entry.address,
              city: entry.city,
              website: entry.website,
            }),
          },
        ],
      })
      .on('functionToolCall', (call) => console.log(`\n  -> ${call.name}(${call.arguments})`))
      .on('content', (delta) => process.stdout.write(delta))
      .on('chatCompletion', (c) => {
        costs.openrouter += (c.usage as any)?.cost ?? 0;
      });

    const final = ((await runner.finalContent()) ?? '').trim();
    return parseJsonLoose<any>(final);
  } catch (err) {
    console.warn(`[Skip] Error: ${err}`);
    return undefined;
  }
}
