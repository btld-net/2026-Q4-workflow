# Cli Tools

## Basics

- npm publish without prefix
- tsconfig

## OpenRouter & Cortecs Calls

```ts
import ky from 'ky';
import { EventSourceParserStream } from 'eventsource-parser/stream';

const cortecs = ky.create({
  baseUrl: 'https://api.cortecs.ai/v1/',
  headers: { Authorization: `Bearer ${process.env.AI_API_KEY_CORTECS}` },
  retry: {
    limit: 3,
    methods: ['get', 'post'],
    retryOnTimeout: true,
    maxRetryAfter: 15_000,
  },
});

const streamSignal = AbortSignal.timeout(300_000);

const streamRes = await cortecs.post('responses', {
  json: { /* model, input, tools, eu_native: true */ stream: true },
  timeout: 60_000, // Per-attempt TTFB limit (does NOT kill res.body)
  signal: streamSignal,
});

const provider = streamRes.headers.get('x-cortecs-provider');

const events = streamRes.body!
  .pipeThrough(new TextDecoderStream())
  .pipeThrough(
    new EventSourceParserStream({
      maxBufferSize: 1024 * 1024,
      onError: 'terminate',
      onComment: () => { /* Skip keep-alives (e.g. ': OPENROUTER PROCESSING') */ },
    }),
  );


for await (const { event, data } of events) {
  if (data === '[DONE]') break;
  const chunk = JSON.parse(data);
  // - Inspect mid-stream errors sent inside HTTP 200 (e.g. error event or finish_reason: "error")
  // - Forward text/reasoning deltas directly with zero framework mutation
  // - Accumulate partial tool-call JSON deltas and run your own tool loop on completion
}

const decision = await cortecs.post('systemone', {
  json: { /* state + questions */ },
  timeout: 8_000,       // Per-attempt limit
  totalTimeout: 20_000, // Hard ceiling across all retries + backoff
}).json();
```

## Console Output

## Additional Packages Used

- Stream Read & Write Zip: 
- Modify Yaml
- Modify Markdown


