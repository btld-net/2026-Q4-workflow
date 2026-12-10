import 'dotenv/config';
import { ApifyClient } from 'apify-client';
import { getDistance } from 'geolib';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { sortBy, uniqBy, sum, memoize } from 'es-toolkit';
import ky from 'ky';
import OpenAI from 'openai';
import type { RunnableToolFunction } from 'openai/lib/RunnableFunction';
import pLimit from 'p-limit';
import type { ChatCompletionMessageParam } from 'openai/resources';

/*
 curl -G "https://nominatim.openstreetmap.org/search" \
  -H "User-Agent: self-storage-scraper/1.0" \
  --data-urlencode "format=json" \
  --data-urlencode "countrycodes=de" \
  --data-urlencode "q=Himmelgeister Strasse 66c, 40225, Dusseldorf"
*/

const FILE = 'selfstorage.yaml';
const MODEL = 'deepseek/deepseek-v4.1-flash';

export const GOOGLE_MAPS_OPTIONS = {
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

const openrouter = new OpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});

function prompt(entry: Record<string, any>, website: string): ChatCompletionMessageParam[] {
  return [
    {
      role: 'system',
      content: `
        Extract self-storage unit sizes and EUR prices ONLY for the exact branch/address in the user message (ignore other cities/branches on the same page).
        If pre-fetched website content is provided, read it first and do NOT call fetch_page on that same URL again (unless it ended with [TRUNCATED] and you pass uncapped: true). Use fetch_page or search_pages only if needed.

        Return a single JSON object and nothing else:
        {"period":"month","vat_excluded":false,"prices":[{"sqm":2.5,"price":59,"teaser_price":1,"teaser_months":1,"comment":""}],"note":""}

        Rules:
        - "period": billing cycle of the extracted prices: "month", "4weeks", or "week". Do NOT convert weekly or 4-week prices yourself — report the raw numbers as shown on the site.
        - "vat_excluded": true only if prices are explicitly net/exkl. MwSt., otherwise false.
        - "price": the REGULAR ongoing EUR rate (after any temporary promo ends). Skip units with no concrete price. Do NOT attach generic "ab X €" starting prices to unrelated sizes.
        - "teaser_price" & "teaser_months": ONLY for temporary promos ("Lockangebot", e.g. "1 € im 1. Monat" or "50% in den ersten 2 Monaten"). Always ensure teaser_price < price, and convert weeks to months (e.g. 8 weeks = 2). If only a temporary discounted price is shown and the regular price is unknown, set price: null and put the discounted rate in teaser_price. Otherwise both must be null.
        - "sqm": floor area in m². If LxW dimensions are given, use LxW. Only if volume (m³) is given without floor area, use m³ / 2. For size ranges with a starting price (e.g. "8–60 m² ab 130 €"), use the lower bound (8).
        - Deduplicate identical (sqm, price) pairs. Keep "comment" under 60 chars and specific to that unit only (never repeat the full price table).
        - If no unit prices are found, return {"period":"month","vat_excluded":false,"prices":[],"note":"short reason"}.
        - Tool budget: max 6 tool calls total. Never invent/guess URLs, query params, or /api/ endpoints — only fetch URLs seen in the page or search results, and never use archive.org, r.jina.ai, or proxy URLs. Only pass uncapped: true if the previous fetch ended with [TRUNCATED]. If prices are behind an interactive booking widget or not public, stop early and return prices: [].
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
    {
      role: 'user' as const,
      content: `Pre-fetched website (${entry.website}):\n${website}`,
    },
  ];
}

export async function callGoogleMaps(client: ApifyClient, options: typeof GOOGLE_MAPS_OPTIONS) {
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

export const TOOL_SEARCH = {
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
    function: memoize(
      (json: { q: string } & Partial<typeof SEARCH_DEFAULTS>) => {
        costs.serper += 0.001; // ~$1 / 1,000 searches
        return ky
          .post('https://google.serper.dev/search', {
            headers: { 'X-API-KEY': process.env.SERPER_API_KEY },
            json: { ...SEARCH_DEFAULTS, ...json },
            timeout: 15_000,
          })
          .json<{ organic?: { title?: string; link?: string; snippet?: string }[] }>()
          .then((res) => res.organic ?? [])
          .catch((err) => `Error: ${err.message}`);
      },
      { getCacheKey: (json) => JSON.stringify({ ...SEARCH_DEFAULTS, ...json }) },
    ),
  },
} satisfies RunnableToolFunction<{ q: string } & Partial<typeof SEARCH_DEFAULTS>>;

export const TOOL_FETCH = {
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
        uncapped: {
          type: 'boolean',
          description: 'Set true only if a previous fetch ended with [TRUNCATED]',
        },
      },
      required: ['url'],
    },
    function: memoize(
      ({ url, uncapped }: { url: string; uncapped?: boolean }) => {
        if (/r\.jina\.ai|archive\.org|allorigins/i.test(url)) return 'Error: URL not allowed';
        const max = uncapped ? FETCH_MAX_CHARS * 10 : FETCH_MAX_CHARS;
        return ky
          .get(`https://r.jina.ai/${url}`, {
            timeout: 30_000,
            retry: 2,
            headers: { Authorization: `Bearer ${process.env.JINA_API_KEY}` },
          })
          .text()
          .then((text) => (text.length > max ? `${text.slice(0, max)} [TRUNCATED]` : text))
          .catch((err) => `Error: ${err.message}`);
      },
      { getCacheKey: ({ url, uncapped }) => `${!!uncapped}:${url}` },
    ),
  },
} satisfies RunnableToolFunction<{ url: string; uncapped?: boolean }>;

function parseJsonLoose<T>(raw: string): T {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  return JSON.parse(raw.slice(start, end + 1)) as T;
}

export async function callScrapingModelForJson(messages: ChatCompletionMessageParam[]) {
  try {
    const runner = openrouter.chat.completions
      .runTools(
        {
          model: MODEL,
          stream: true,
          tools: [TOOL_SEARCH, TOOL_FETCH],
          messages,
        },
        { maxChatCompletions: 6 },
      )
      .on('functionToolCall', (call) => console.log(`\n  -> ${call.name}(${call.arguments})`))
      .on('content', (delta) => process.stdout.write(delta))
      .on('chatCompletion', (c) => {
        costs.openrouter += (c.usage as any)?.cost ?? 0;
      });

    const final = ((await runner.finalContent()) ?? '').trim();
    if (!final) return { period: 'month', vat_excluded: false, prices: [], note: 'max_turns_reached' };
    return parseJsonLoose<any>(final);
  } catch (err) {
    console.warn(`[Skip] Error: ${err}`);
    return undefined;
  }
}

if (!existsSync(FILE)) {
  const client = new ApifyClient({ token: process.env.APIFY_TOKEN });
  const result = await callGoogleMaps(client, GOOGLE_MAPS_OPTIONS);
  writeFileSync(FILE, stringify(result, { blockQuote: 'literal' }));
  console.log(total());
}

const content: Record<string, any>[] = parse(readFileSync(FILE, 'utf8'));
const limit = pLimit(10);

const limited = (entry: Record<string, any>) =>
  limit(async () => {
    if (entry.scrapePrices) return;
    console.log(`\n\n=== ${entry.title} (${entry.city ?? entry.address}) ===`);
    const website = await TOOL_FETCH.function.function({ url: entry.website });
    entry.scrapePrices = await callScrapingModelForJson(prompt(entry, website));
    writeFileSync(FILE, stringify(content, { blockQuote: 'literal' }));
    console.log(total());
  });

await Promise.all(content.map(limited));
