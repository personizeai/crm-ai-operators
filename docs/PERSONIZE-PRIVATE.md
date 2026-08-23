# Running on Personize Private (self-hosted)

crm-ai-operators runs against **Personize Private** — the self-hosted Personize
gateway (one Docker container, your Postgres, your LLM). The same operations and
engine run fully inside your network: raw CRM data never leaves your
infrastructure. This is the wedge for regulated industries where the hosted cloud
isn't an option.

## How it works

All Personize access funnels through the lib modules, which talk to a single
`client`. In private mode, `client` is a **fetch-based gateway shim**
(`src/core/lib/gateway-client.ts`) that translates the SDK calls the operations
make into the gateway's REST API. Hosted mode is unchanged and the gateway path
is inert unless you turn it on.

```
Operations ─▶ lib (recall/persist/ai/governance/…) ─▶ client
                                                        ├─ hosted  → @personize/sdk → Personize Cloud
                                                        └─ private → gateway shim (REST) → your gateway
```

## Enable it

Set the mode and point at your gateway (see `docs/` "Personize Private" handbook
for standing up the container):

```bash
PERSONIZE_MODE=private            # or omit — auto-selected when GATEWAY_URL is set
PERSONIZE_GATEWAY_URL=https://your-gateway-host
PERSONIZE_GATEWAY_KEY=your-gateway-bearer   # the GATEWAY_API_KEY you configured
```

`PERSONIZE_SECRET_KEY` is not used in private mode. `DRY_RUN=true` still applies.

**Minimum gateway version: 0.6.14** (check with `GET /version`). Property writes
(`setProperties`, `saveRecords`, the `serverOutputs` fallback) send a properties-only
`/memory/save`:

- **≤ 0.6.11** rejects it outright with `content is required`.
- **0.6.12** accepts it, but answers HTTP 200 with `success:false` when it cannot embed
  the row. The properties land and are readable by identity and by filter, but nothing
  semantic finds them — so the shim raises that verdict rather than report a write that
  half-happened. Usable, but only with an embedding provider configured.
- **0.6.13+** exempts properties-only writes from the embedding verdict; they report
  `success:true` on a box with no model and no embedding provider at all.
- **0.6.14** additionally fixes identity lookups for the non-email/website keys (see
  below). `0.6.12` and `0.6.13` have since been purged from the registry — published
  tags are `stable`, `0.6.9`, `0.6.11`, `0.6.14` — so pin `0.6.14`.

An **embedding provider is still required for everything else** — content saves,
`/memory/search`, and the semantic document routing that governance depends on. Set
`EMBEDDING_MODEL` / `EMBEDDING_BASE_URL` (or `OPENROUTER_API_KEY` / `OPENAI_API_KEY`)
unless you are only writing structured properties.

**Key records on email (contacts) and domain (companies).** On 0.6.14 every key kind
round-trips — `email`, `websiteUrl`, `phoneNumber` and custom keys
(`customKeyName`/`customKeyValue`, e.g. a CRM id) all save and resolve, over HTTP and
MCP. (On 0.6.11–0.6.13 the non-email/website keys saved successfully and then returned
`unresolved` on lookup; fixed in 0.6.14.)

This engine still keys contacts on email and companies on domain, and carries the CRM
id as an ordinary `crm_record_id` property rather than an identity key. Keep it that
way: one identity kind end to end avoids the record splits described in the private
playground's F5 finding, and it keeps the engine working against gateways older than
0.6.14. Custom-key identity is now available if you need it — just don't mix kinds for
the same record.

The `crmops` Postgres interchange layer (see [docs/CRMOPS.md](CRMOPS.md)) has the
same 0.6.14 floor and the same identity rule for its two email/domain-keyed tables
(`contacts`, `companies`) — but its three CRM-id-keyed tables (`deals`, `products`,
`engagements`) currently hard-code `email` as well, which is wrong for them and is
tracked as a known limitation in that doc rather than fixed here.

## What works, and what's hosted-only

Capability flags (`src/core/config.ts`) gate features by backend. Operations
declare what they need via `requires: [...]`; the runner refuses an op with a
clear message when the backend can't meet it, and the triage menu hides them.

| Capability | Hosted | Private | Notes |
|---|---|---|---|
| Filtered record queries | ✅ | ✅ | Dispatcher routing + operation recall |
| Property writes / structured save | ✅ | ✅ | `/memory/save` with authoritative properties |
| Prompt generation (governed `ai()`) | ✅ | ✅ | Gateway `/prompt` |
| Bulk memorize | ✅ | ✅ | Hosted Bedrock Batch / gateway `/memory/import` |
| Guidelines (governance) | ✅ | ✅ | `shape:'document'` + recordless retrieve |
| **serverOutputs → property sync** | ✅ server-side | ✅ **client-side fallback** | ai() writes properties from the validated output using the same collectionId/propertyId mapping — same declarative contract, run client-side |
| **Autonomous subagents** (`ai({ autonomous: true })`) | ✅ | ❌ | `research.*` ops require `subagent`; refused in private until the gateway subagent contract ships |
| **Rubric eval** (`evaluate`) | ✅ | ❌ | Use the self-check instruction pattern instead (works on both) — see `lib/instruction-patterns.ts` |
| Multi-step `instructions[]` | ✅ | ❌ | Needs server-side `<output>` extraction; use single-prompt instructions |
| Outbound platform webhooks | ✅ | ➖ | Gateway has no outbound events; drive dispatch via its `/schedules` (cron/rate) instead |
| **Personize-managed CRM sync** (`managedSync`) | ✅ | ❌ | Personize Private ships without CRM connectors. `crm.sync-core` / `crm.sync-out` / `crm.sync-schedule` are refused up front; use `crm.sync-import` |
| **Personize-brokered CRM calls** (`crmPassthrough`) | ✅ | ❌ | Same reason. Private mode reaches the CRM with the customer's own credential — see below |
| Governance lookups | ✅ | ✅ | A transport failure throws instead of reading as "this org has no guidelines" |

Operations unavailable in private mode today: `research.account-deep-dive`,
`research.contact-background` (autonomous web research), and the three
Personize-managed sync operations (`crm.sync-core`, `crm.sync-out`,
`crm.sync-schedule`). Everything else — scoring, analysis, generation (incl. the
self-verifying outreach sequence), reports, optimize, and all dispatch patterns
(sequential/parallel/batch/chain/triage) — runs.

## CRM access in private mode

Personize Private has no CRM connectors, so the engine talks to the CRM with a
credential the customer supplies. It stays inside their network, which is the
point of the private deployment.

```bash
# HubSpot — one private-app token
HUBSPOT_PRIVATE_APP_TOKEN=pat-na1-...

# Salesforce — instance host, plus a connected app's client credentials
SALESFORCE_INSTANCE_URL=https://acme.my.salesforce.com
SALESFORCE_CLIENT_ID=...
SALESFORCE_CLIENT_SECRET=...
# …or a pre-issued session instead of the client credentials:
# SALESFORCE_ACCESS_TOKEN=00D...
```

Salesforce sessions expire on an org-configured timeout, so with client
credentials the engine mints its own token at `/services/oauth2/token`, caches it,
and re-mints once on a 401 — there is nothing to rotate by hand. A pre-issued
`SALESFORCE_ACCESS_TOKEN` is honored as-is and is *not* refreshed, so it will
start failing when the session times out; prefer the connected app.

Operations are unchanged: they still call `crmPassthrough`, which picks the
transport (`src/adapters/crm-direct.ts`). The Personize passthrough always wins
when it is available, so a token left in a hosted environment cannot reroute that
org's traffic — and its audit trail — around Personize.

- **Sync in:** `crm.sync-import` pages contacts/companies through that transport,
  maps native fields with the *same* manifest `crmFields` hosted sync uses, and
  writes them as authoritative properties. Contacts are keyed by email and
  companies by domain — never mixed, because the gateway keys records
  deterministically per identity kind. HubSpot is paged over the REST cursor;
  Salesforce over SOQL with `nextRecordsUrl`.
- **Sync out:** the inline `crmWriteback` path works unchanged; it now travels
  over the direct client instead of the passthrough.
- **Scheduling:** the gateway's PG-native `/schedules` replaces `crm.sync-schedule`.

### Salesforce specifics

- **Lead *and* Contact are pulled** into the unified `contacts` collection, each
  tagged with `crm_object_type`. That tag is what routes write-back back to the
  right sObject (`salesforceObjectFor`), so scores on a Lead land on the Lead.
- **Account `Website` is normalized to a bare domain** on import, so the same
  company keys identically whether it came from Salesforce or HubSpot. Without
  that, `https://www.acme.com/` and `acme.com` would be two records the gateway
  never reconciles.
- Custom-field provisioning still needs the Tooling API; grant field-level
  security after setup as in hosted mode.

## Setup (schema + guidelines)

The engine needs its collections (contacts, companies, conversations, signals,
tasks, projects, plus the engine's own dispatch-routes, orchestrator-config,
orchestrator-logs, operation-runs) and the 18 guidelines. On the gateway, provision
these with its own schema tools rather than the hosted `setup.apply`:

- **Collections + entity types:** the gateway's `/collections` and `/entity-types`
  REST endpoints (or the `collection_*` / `schema_manage` MCP tools). The shapes in
  `manifests/core/` are the source of truth for what to create.
- **Guidelines:** save each `manifests/core/guidelines/*.md` as a governance
  document — `POST /memory/save` with `shape:"document"`, `docType:"guideline"`.

## Triggering work

Hosted uses webhooks. Private has no outbound events, so drive the dispatcher on a
schedule using the gateway's PG-native scheduler:

```bash
curl -X POST $GW/schedules -d '{"name":"dispatch","schedule":"rate(5 minutes)","payload":{"prompt":"run dispatch cycle"}}'
```

…or run the engine's own loop on a cron in your cluster.

## Validation status

The gateway shim's endpoint contracts follow the Personize Private handbook
v0.5.0. The pure translation logic (filter nesting, response mapping, capability
gating, client-side output fallback) is unit-tested via a stubbed fetch. The
end-to-end path against a live gateway is exercised by
`src/__tests__/gateway-integration.test.ts`, which **skips unless
`PERSONIZE_GATEWAY_URL` is set** — run it against a real gateway to validate:

```bash
PERSONIZE_MODE=private PERSONIZE_GATEWAY_URL=http://localhost:3000 \
  PERSONIZE_GATEWAY_KEY=... npm test
```

A local gateway for this is provided in `docker-compose.gateway.yml`.
