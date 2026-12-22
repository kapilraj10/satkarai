# Satkar HMS backend AI installation and operation

Checked on 22 December 2026 in the local project.

**The AI integration is installed. Live model generation remains unverified.** The last running demo returned HTTP 200 from `GET /api/ai/providers` with `ai_enabled: true`. That flag only permits requests. It does not establish that a provider has a usable key, budget or model. The local services remain stopped.

## Verification

| Check | Result |
| --- | --- |
| Runtime and dependency | Node.js v24.21.0 and @anthropic-ai/sdk 1.24.0 installed |
| Backend types | `node_modules/.bin/tsc --noEmit` passed |
| Offline behavior | Passed. The reproducible check below exercises scoring, fallback, budget blocking, key handling and simulated success and failure |
| Configuration | No root .env file or APP_SECRET in the inspection shell. The stopped deployment's stored provider configuration was not inspected |
| External generation | No live request, billable tokens or business data sent during this check |

## How a request works

AI runs inside the NestJS backend. There is no separate model server to start in this project. Anthropic uses the SDK. OpenAI-compatible and Gemini adapters use Node's fetch API.

1. A user with write access requests `POST /api/crm/leads/:id/intelligence` or `POST /api/ai/district/:district/summary`. An unprocessed district returns its status immediately.
2. The backend builds facts locally. Lead scores range from 0 to 100 and use category, source count, address, verification, review and sales stage. The local summary works without a provider.
3. If `ai.enabled` is true, the backend selects the first enabled provider ordered by ID. It does not automatically retry another provider. A fresh database defaults to disabled.
4. The backend checks for a stored key, daily request capacity and daily and monthly budgets. It estimates the next cost using 4,000 input tokens and the configured output limit. This is an estimate. Concurrent calls can pass the same budget check.
5. For an allowed request the backend decrypts the key and calls the provider. Lead prompts include the business name, location, address, category, stage, review and up to 1,000 characters of notes. District prompts include opportunity data. Use synthetic records for testing.
6. The API stores generated or local results in `ai_outputs`. Provider attempts appear in `ai_usage` as `ok`, `blocked` or `error`. Disabled AI or no enabled provider returns a local result before usage logging.

## Verify live generation when the deployment is running

1. Configure a stable private APP_SECRET of at least 32 characters for the API. Compose requires it. Preserve the existing value when keys are already stored. A new installation can generate one with `openssl rand -hex 32`. Keep secrets outside version control.
2. As admin, open **AI Intelligence**. Configure one approved provider with its HTTPS base URL, exact model ID, API key, token prices per million, budgets, daily request limit and maximum output tokens. Enable the provider and AI in Settings.
3. Check the authenticated `GET /api/ai/providers` response. Expect `secret_configured`, `ai_enabled`, the selected provider's `enabled` and `has_key` to be true, with an empty `allowance.reasons` array.
4. Generate intelligence for one synthetic lead. This can incur provider charges. Confirm **ai.used is true**, **ai.text contains a meaningful response**, and the provider and model match. Check the corresponding `ok` event in `GET /api/ai/usage`.
5. If the endpoint returns HTTP 200 with `ai.used: false`, read `ai.note`. For a block, check the selected provider's key and limits. For an error, check credentials, model access, endpoint and connectivity. An empty response can still be logged as successful, so inspect the text too.

## Repeatable offline check

Run from the repository root after installing dependencies. This compiles the backend into a temporary directory, substitutes an in-memory database and intercepts fetch. It leaves the local services stopped.

```bash
set -e
export NODE_PATH="$PWD/node_modules"
export CHECK_DIR="$(mktemp -d)"
node_modules/.bin/tsc --outDir "$CHECK_DIR"
node <<'JS'
const assert = require('node:assert/strict')
const ai = require(process.env.CHECK_DIR + '/ai.js')
process.env.APP_SECRET = require('node:crypto').randomBytes(32).toString('hex')
const key = ai.encrypt('synthetic-key')
assert.equal(ai.decrypt(key), 'synthetic-key')
assert.equal(ai.score({category:'Hotel',source_count:2,stage:'new'}).score,45)
let enabled = false, calls = 0
const events = []
const provider = {id:'demo',kind:'openai-compatible',model:'test',
  base_url:'https://example.org/v1',enabled:true,key_ciphertext:key,
  input_usd_per_mtok:1,output_usd_per_mtok:2,max_output_tokens:100,
  daily_budget_usd:0,monthly_budget_usd:1,daily_request_limit:2}
const db = {async query(sql,args) {
  if(sql.includes('FROM settings')) return {rows:[{value:enabled}]}
  if(sql.includes('FROM ai_providers')) return {rows:[provider]}
  if(sql.includes('INSERT INTO ai_usage')) {
    events.push(sql.match(/'(ok|blocked|error)'/)[1])
    return {rows:[]}
  }
  assert.match(sql,/FROM ai_usage/)
  return {rows:[{day:0,month:0,requests:0}]}
}}
global.fetch = async () => {
  if (++calls > 1) throw Error('simulated outage')
  return Response.json({choices:[{message:{content:'Sample'}}],
    usage:{prompt_tokens:10,completion_tokens:5}})
}
async function check() {
  const run = () => ai.narrate(db,'tester','lead-summary','demo','Sample')
  assert.equal((await run()).used,false)
  enabled = true
  assert.match((await run()).note,/daily budget reached/)
  assert.equal(calls,0)
  provider.daily_budget_usd = 1
  const result = await run()
  assert.equal(result.used,true)
  assert.equal(result.text,'Sample')
  assert.equal(result.cost_usd,0.00002)
  assert.match((await run()).note,/simulated outage/)
  assert.deepEqual(events,['blocked','ok','error'])
  console.log('Offline AI checks passed')
}
check().catch(error => {console.error(error); process.exitCode = 1})
JS
```

See [AI logic](api/ai.ts), [API routes](api/platform.ts), [database schema](db/004_platform.sql) and [integration tests](tests/platform.js).
