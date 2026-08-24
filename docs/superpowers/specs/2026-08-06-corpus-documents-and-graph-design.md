# Corpus Documents & Relationship Graph — Design Spec

**Date:** 2026-08-06
**Status:** Design — approved for planning, **amended 2026-08-24** (see "Amendment — 2026-08-24" at the end; Components 2 and 3 require a re-review checkpoint before implementation planning)
**Scope:** Add the two missing layers of the Personize model to crm-ai-operators — customer **documents** and the relationship **graph** — and make the repo demonstrate them to a cross-industry, lead-facing audience.

---

## Purpose

crm-ai-operators exists so that companies evaluating Personize can see what an AI-operable CRM looks like. Today it demonstrates two of the four layers of the platform and quietly misrepresents the other two: the setup provisions document types and graph relations that **no operation ever uses**.

This spec closes that gap with one coherent pipeline rather than a scatter of features, and packages it so a prospect in any industry recognises their own world within 90 seconds of opening the README.

| Layer | Answers | Status before this work |
|---|---|---|
| Properties | *What is this record?* | Covered |
| Atomic memories | *What happened?* | Covered — and overused |
| **Documents** | *What do we think, and what have we committed to?* | Provisioned, never used |
| **Graph** | *How does any of it connect?* | Provisioned as foreign keys; never used |

---

## The problem, with evidence

### 1. The document registry is a promise the repo does not keep

`manifests/core/document-types/document-types.json` declares ten types — `meeting-brief`, `proposal`, `mutual-action-plan`, `win-loss-report`, `call-summary` — and `apply-document-types.ts` provisions them on the org during `setup.apply`.

Then:

```
grep -rn "context.create|context.update|shape:|recordIds" src/core/operations/   → 0 hits
grep -rn "relations"                                       src/core/operations/   → 0 hits
```

The operations that produce exactly those artifacts store them elsewhere:

| Operation | Produces | Stored as |
|---|---|---|
| `generate.mutual-action-plan` | a MAP | stringified properties on a `projects` record |
| `report.win-loss` | a report | stringified properties on a `projects` record |
| `generate.proposal` | Markdown proposal | not persisted — returned in the operation result |
| `generate.meeting-brief` | a brief | not persisted — regenerated from atoms on every run |
| `analyze.call-summary` | call analysis | flat properties on a conversation record |

`AGENTS.md` declares the graph edge protocol **MANDATORY**; no code in the repo follows it.

### 2. `sync.call-transcripts-bulk` ships the anti-pattern as the flagship

`src/core/operations/impl/sync-call-transcripts-bulk.ts:163` already names the structure we want, then destroys it:

```ts
extractionPrompt: "Extract from this sales call or meeting: pain points, objections raised,
  buying signals, competitor mentions, next steps agreed, timeline indicators,
  and overall deal sentiment. Max 500 chars."
```

A 45-minute call becomes ~200 atoms anchored to a contact email. Six meetings become ~1,200. Six specific failures follow, and each one drives a design decision below:

1. **Adjacency is severed.** "That's a dealbreaker" is meaningless without its antecedent. The extractor compensates with lossy paraphrase — of text you may later need verbatim.
2. **Speaker and stance collapse.** "Pricing is too high" — the buyer's objection, or our rep predicting one? Downstream generators then act on the ambiguity.
3. **Pairs cannot be stored.** The unit of value is pain→claim, objection→response, ask→commitment. Atomisation stores each half as an unrelated fact; the link is stored nowhere.
4. **Retrieval degrades with volume.** A search for "pricing" returns a dozen near-duplicate shards from three minutes of one call, crowding out four other meetings. More data makes recall worse.
5. **Deltas are invisible.** "Budget is Q2" and "budget is Q4" both exist, dated. *"The timeline slipped twice"* exists nowhere. Atoms hold states, never changes.
6. **It costs more** — both to extract and to re-reason over on every read.

The operation also uses the deprecated v1 `memorizeBatch` / `extractMemories` surface (sunset 2026-07-15).

### 3. The graph models the database schema, not the business

The eleven relations in `graph-relations.json` — `belongs_to`, `has_conversation`, `has_signal`, `has_task`, `has_log`, `has_contact`, `linked_to_contact`, `linked_to_company`, `grouped_in`, `targets_operation` — are foreign keys re-expressed as edges.

**The test an edge must pass:** it encodes something *not derivable from a property lookup on either endpoint*, and it is worth *traversing*. Every current relation fails both halves. `contact.has_task` is `task.contact_email` read backwards.

Two concrete defects:
- `belongs_to` shadows a Personize **system rule** that already builds `contact.company_domain → works_at` (`src/core/lib/graph.ts:39`), with a worse name.
- `belongs_to` / `has_contact` are hand-rolled inverses instead of using `inverseType`.

Consequence: the graph cannot answer one question a property query couldn't.

### 4. Setup provisions a fraction of what the APIs support

| API capability | Manifest today | Consequence |
|---|---|---|
| Doc-type `constraint_level`, `scoring_boost`, `intent_boosts`, `routing_keywords`, `always_on_eligible`, `require_rfc2119`, `min/max_words`, `output_structure_hint`, `agent_instruction`, `when_to_use`, `example_titles` | manifest carries `{name, displayName, description, tags}`; only `type_name`/`label`/`description` are sent | Doc types are a naming convention, not a contract. **Not an oversight:** `apply-document-types.ts:89` documents that the endpoint does not model tags, root-caused live in `49dca60`. The gap is that the *manifest* never offered the steering fields, not that the apply step dropped them. |
| Tag `aliases[]` | absent | Agents invent `pain-point` / `painpoint` / `pain_points`; nothing snaps them to canonical |
| Relation `isSymmetric`, `inverseType`, `defaultWeight`, `category`, `examples` | absent | Manual inverse duplicates; no weighting for ranking |
| **Graph rules** (`v1_1.memory.graph.createRule` — Channel B property→edge inference) | **no manifest exists** | An entire capability is unprovisioned |

The tag vocabulary is lifecycle-only (`draft`, `approved`, `archived`, `outbound`) with zero content semantics, so "every pricing commitment on this account" is unexpressible.

---

## The model

Documents are not a fourth place to put things. They are **the middle layer where meaning is manufactured before it is projected into the other stores.**

```
  Raw corpus                    transcript · PDF contract · email thread · deck
  (never retrieved whole)
        │  ① ONE LLM pass, against a declared section schema
        ▼
  Encounter Record              one per source artifact
  (sectioned · verbatim-preserving · section-addressable)
        │
        ├── ② save({shape:'document', …}) + record target               the document
        ├── ③ setProperties(sections → typed properties)              upsert · no AI · verbatim
        ├── ④ relations[] on the same upsert                          ## Participants → edges
        ├── ⑤ saveRecords(tasks)                                      ## Action items → tasks
        └── ⑥ memory.save({shape:'shortform'}, <8 distilled bullets>) ~8 curated atoms
        │
        │  roll up by section-merge, continuously
        ▼
  Account Dossier               one per company — what agents actually read
  (the only place a delta can live)
```

### Three properties this buys

**One expensive pass, one trivial pass.** Step ① is the only place an LLM reads the corpus. Step ⑥ is a registration, not a re-extraction — the bullets are already atom-shaped, so ~500 chars at `tier:'basic'` replaces a 60,000-char transcript at `pro`. Volume drops from ~200 atoms per meeting to ~8, and each survivor is a genuine cross-account search key with a pointer back to its document.

**The document is the source; everything else is a projection.** Fix the encounter record once, re-project, and properties, edges, tasks, and atoms all correct themselves. Today the dependency runs the other way — atoms are the source and everything is re-derived by re-reading them.

**Provenance throughout.** Every projected property carries its document id and section header. Every derived edge carries `evidenceDocumentIds`. `budget_confirmed = true` points at the sentence that says so.

### Why projection beats native extraction

> **Amended 2026-08-24.** The original version of this section argued against
> `options.enrich`, describing it as a scored, thresholded property-extraction
> mode (`maxProperties` 15–50, `minPropertyScore` 0.2–0.4). **That description was
> wrong, and it was wrong when written** — not merely overtaken by events.
> `options.enrich` maps to `aiExtraction`
> (`save-dispatcher.ts:239`), which rewrites the document's own content into
> optimized markdown and derives retrieval metadata (trigger keywords, synthetic
> queries, tags). It never writes typed properties on a linked record at all. The
> scored mechanism cited lives in the unrelated shortform/memorizePro atomic path
> (`property-selector.service.ts`). The argument below replaces it, against the
> real competitor.

The native competitor is **`options.extractProperties`**, which shipped in gateway
`0.6.11` (2026-08-08), after this spec was written. It is a third mechanism,
distinct from both `enrich` and the shortform selector: `shape:'document'` +
`options.extractProperties:true` + `options.collectionIds:[…]` + a record target.
Its extraction is **declared, not scored** — `buildCollectionSpecs` targets every
non-deleted property in the named collections, one LLM call per collection, with
no embedding-similarity ranking anywhere in the path.

That concedes the largest point this section used to claim. "You get what you
declared, not a similarity-ranked sample" is no longer a differentiator: native
extraction now offers the same guarantee. Three narrower advantages survive, and
they are the honest case for projection:

1. **Sentence-level provenance.** `extractProperties` reads raw document content,
   so a returned property has no pointer back to the text that produced it.
   Projection runs from a parsed, section-addressed encounter record, so
   `budget_confirmed = true` can point at the sentence that says so. If provenance
   is not required for a given collection, this advantage is worth nothing.
2. **Per-field gap visibility.** Projection's contract is "the manifest names it,
   or you see a visible gap." `extractProperties` returns whatever it found across
   the whole collection, with no per-field signal distinguishing "absent from the
   source" from "not extracted."
3. **Structural pairing.** Pain→claim adjacency, stance, and "the timeline slipped
   twice" deltas come from the section schema. Native extraction has no pairing or
   delta model.

Against those, `extractProperties` costs one LLM call **per collection** inside the
request (capped at 5, each with its own timeout, all before the response returns),
versus one pass across the whole section schema.

**This is now a genuine fork, not a settled question.** For collections where
provenance and gap-visibility are not required, `ingest.corpus` could delegate
steps ② and ③ of the pipeline to a single native call and skip
`projectToProperties` entirely. The likely resolution is per-collection rather than
global — see Open Question 2 in the amendment note at the end of this spec.

### Atoms are not switched off — they are earned

Documents cannot cheaply answer *"which accounts mentioned SOC2 pain this quarter?"* That is a vector search across records and it needs atoms. Curated atoms preserve that capability at roughly 4% of the volume.

The rule the repo teaches: **atoms are an output of the pipeline, not the ingest target.** They remain correct for genuinely atomic, source-less facts ("prefers morning meetings"). They are wrong as the ingest shape for a corpus.

Atoms are emitted at **encounter level only**, never at dossier roll-up — otherwise every roll-up re-duplicates the same facts.

---

## Component 0 — Compatibility, levels, and the upgrade path

The repo is public and forked. A fork is a **copy, not a dependency** — there is no `npm update`. Existing users also have recorded onboarding and marketing material built on the current surface. Everything below is therefore governed by one rule:

> **Additive only. No command changes, no required new configuration, no behaviour change in any existing operation's default path.**

### 0.1 Two axes, never conflated

The first draft of this spec confused them. They are independent:

| Axis | Policy | Visible to users? |
|---|---|---|
| **API currency** — deprecated v1 → v1.1 | **Fix everywhere. Non-negotiable.** The repo's job is to show best patterns; shipping a sunset API call fails that. | No — same operation names, inputs, outputs |
| **Data shape** — shred vs structure | **Keep both.** Document the decision rule. | Yes — new operations alongside old |

This resolves the contradiction: `sync.call-transcripts-bulk` keeps its *shape* (it is half the comparison) and has its *API* modernised. The comparison then contrasts two current-API paths differing only in shape — which is a fair comparison rather than a strawman.

**Urgent, independent of this work:** `sync.call-transcripts-bulk` is the only operation on deprecated v1 (`memorizeBatch` + `extractMemories`, `sync-call-transcripts-bulk.ts:159-183`). That surface's **sunset was 2026-07-15 — already past.** It may be failing in production now. Verify and fix ahead of everything else in this spec.

`gateway-client.ts:175` exposes a `memorizeBatch` shim already mapping to `/memory/import`; rename to `import` with a deprecated alias so private mode keeps working.

Not deprecated, do not "fix": `persist.ts` uses `memory.upsert` (current since SDK 0.16.0); `recall.ts` deliberately uses top-level `client.retrieve` over `v1_1.memory.retrieve` because the latter is org-gated (see Verify §7).

### 0.2 Capability levels, not versions

Versioning a forked pattern library creates exactly the "two designs" problem to avoid. Levels do not — they compose, and every level stays correct.

| Level | Name | Shape | Operations |
|---|---|---|---|
| **1** | Records | properties + atoms | all 29 today — **unchanged** |
| **2** | Documents | corpus → encounter → dossier | `ingest.corpus`, `brief.roll-up-account`, 2 retrofits |
| **3** | Graph | relationship intelligence | 2 `graph.*` operations + a graph section on `report.pipeline-health` |

`OperationEntry` gains `level?: 1 | 2 | 3` (default `1`), alongside the existing `mode` / `category` / `status` / `cost` / `run_mode` / `requires` metadata. This follows locked architectural decision #5 — operations declare metadata so agents can reason about them — rather than inventing a new concept.

`operation_list` (MCP) and `crm-agent operation list` (CLI) group by level. A fork's AI running the command it already knows immediately sees what it has and what exists above it.

**Level 1 operations do not become wrong.** `analyze.call-summary` writing conversation properties is still the correct Level 1 answer. A guideline states the decision rule; neither is deprecated.

### 0.3 Preventing genuine duplication

One real collision exists: `analyze.call-summary` (L1) and `ingest.corpus` (L2) both consume calls. Running both double-writes.

`OperationEntry` gains `supersedes?: string[]`. `ingest.corpus` declares `supersedes: ["analyze.call-summary", "sync.call-transcripts-bulk"]`. The dispatcher skips a superseded operation for a record type when its superseding operation is configured, and `operation_list` renders the relationship. This is a declarative answer to "two versions" rather than a documentation plea.

### 0.4 Self-service upgrade for forks

No new command. `setup.diff` gains `--level <n>` and reports what a level requires that the org lacks:

```
$ crm-agent setup diff --level 2
Level 1  ✓ 13 collections · 18 guidelines · 22 CRM fields
Level 2  ✗ missing: 3 doc-types (encounter_record, account_dossier, obligation_record)
           missing: 7 document tags
         → crm-agent setup apply --level 2
```

`setup.apply` gains `--level <n>` (default: apply everything present in `manifests/`, preserving today's behaviour exactly).

New `docs/UPGRADING.md`, written **for the agent in a fork**, not for a human: how to detect the current level, what each level adds, the file-by-file adoption order, and the explicit statement that Level 1 remains supported.

**Backing out.** There is no `setup un-apply`, and this spec does not add one. `UPGRADING.md` states plainly what reverting means: stop running the Level 2/3 operations (they are additive — nothing else depends on them), and remove the documents with `deleteResource({ type: 'document' })` if you want the data gone. Doc-types and relation types left provisioned on the org are inert.

### 0.5 Onboarding surface — frozen

Verified against `README.md`. These must not change, and nothing in this spec changes them:

- `app.personize.ai/hubspot` signup → OAuth → dashboard
- `crm-agent setup verify | diff | apply --crm hubspot`
- `npm run setup:verify | setup:diff | setup | operation:list | operate | engine`
- the three connection paths (MCP · Personize Skill · CLI)
- the 22 `personize_*` CRM fields table
- the "fill your governance before setup" warning and `manifests/local/` override

Three managed exceptions:

1. **Operation counts in prose.** README states "29 operations" in three places. That is currently accurate (`OPERATION_NAMES.length === 29`). It stops being accurate the moment this work lands, and any onboarding material recorded against the number goes stale with it. Fix: replace hardcoded counts with a pointer to `operation:list`, and never reintroduce a number.
2. **`setup.apply` does more, silently.** It already applies doc-types, tags, and graph-relations without the README mentioning them; this spec adds graph-rules. Same command, same output shape, more lines. Additive.
3. **New properties stay Personize-side.** Design rule: **Level 2 and 3 projections must not add CRM writeback fields by default.** The 22-field table stays at 22, and no `personize_*` property appears in a customer's CRM without an explicit opt-in.

### 0.6 Documentation audit

| File | Change | Risk to existing material |
|---|---|---|
| `README.md` | drop hardcoded counts; add an "Advanced capabilities (Level 2–3)" section **below** the existing catalog | none — Getting Started untouched |
| `AGENTS.md` | add corpus protocol §; rewrite the graph-edge § to cite real operations; add level awareness to "How to use the operations registry" and "How to add a new operation" | none — additive sections |
| `CLAUDE.md` | add the two new docs to session-startup reads | none |
| `docs/CAPABILITY-MENU.md` | new namespaces; status summary; "How to extend" gains pack authoring | none |
| `docs/ARCHITECTURE.md` | four-layer model | none |
| `docs/AI-INSTRUCTIONS.md` | corpus-extraction pattern for `client.ai.prompt()`; `attachments` for PDF corpora (already documented) | none |
| `docs/DISPATCHING-SUBAGENTS-ON-CRM-RECORDS.md` | stale "29 operations" reference | none |
| `skills/crm-ai-operators/SKILL.md` | decision rule: corpus vs shortform | none |
| `skills/solution-architect/references/memorization-strategy.md` | **highest priority.** Line 34 currently tells agents to *skip* "call recording transcript, unstructured notes" — the workaround for the missing capability. Becomes "route to `ingest.corpus`." | none — strictly better advice |
| `skills/solution-architect/references/new-operation-guide.md` | document `level` and `supersedes` | none |
| `skills/solution-architect/references/customization-guide.md` | pack authoring | none |
| `skills/solution-architect/references/operation-clusters.md` | new clusters | none |
| **new** `docs/DOCUMENTS-AND-GRAPH.md` | the four-layer model, decision rules, projection contract | — |
| **new** `docs/UPGRADING.md` | fork upgrade path, agent-facing | — |
| `.env.example` | **no change** — no new required variables | none |

That `memorization-strategy.md` line is worth calling out: the repo already knows corpora are a problem and its current answer is "don't ingest them." This work replaces avoidance with a method.

---

## Component 1 — Manifest & setup upgrade

No new machinery. The manifest schemas widen to cover what the APIs already accept, and one new manifest type is added.

### 1.1 Document types become contracts

The Personize doc-type registry has **no native section-schema field.** The section schema therefore lives in the repo manifest and is used two ways: compiled into `output_structure_hint` + `agent_instruction` when provisioning the org, and consumed directly by `ingest.corpus` as the extraction contract and projection map. **The repo enforces sections; the registry advertises them.** This must be stated plainly in the docs so nobody assumes server-side validation.

```jsonc
{
  "type_name": "encounter_record",
  "label": "Encounter Record",
  "description": "Structured extract of one meeting, call, or document exchange.",
  "constraint_level": "soft",
  "routing_keywords": ["meeting", "call", "transcript", "discovery"],
  "when_to_use": "Retrieve when the question concerns what was said in a specific interaction.",
  "agent_instruction": "Quote verbatim from ## Claims we made and ## Offers. Never paraphrase.",
  "min_words": 120,
  "max_words": 1200,
  "sections": [
    { "header": "Participants",             "required": true },
    { "header": "Pain points raised",       "required": true,  "verbatim": true },
    { "header": "Claims we made",           "required": false, "verbatim": true, "tags": ["commitment"] },
    { "header": "Objections and responses", "required": false, "paired": true },
    { "header": "Offers and pricing",       "required": false, "verbatim": true, "tags": ["commitment", "pricing"] },
    { "header": "Action items",             "required": true },
    { "header": "Open questions",           "required": false },
    { "header": "Deltas vs last encounter", "required": false }
  ],
  "projections": {
    "relations":  { "from_section": "Participants" },
    "tasks":      { "from_section": "Action items", "collection": "tasks" },
    "properties": {
      "budget_confirmed":  { "from_section": "Deltas vs last encounter", "collection": "companies" },
      "decision_timeline": { "from_section": "Deltas vs last encounter", "collection": "companies" },
      "primary_pain":      { "from_section": "Pain points raised",       "collection": "companies" }
    }
  }
}
```

`sections[]` declares the document's shape; `projections` declares where each section goes. One mechanism each — an earlier draft expressed projection targets in both places.

`apply-document-types.ts` changes: stop dropping fields, pass the full `CreateDocTypePayload`, and compile `sections[]` into `output_structure_hint`. Built-in types (`is_builtin: true`) are not patchable — skip them with a log line rather than failing.

### 1.2 Tags gain semantics and aliases

Add content-semantic tags — `pain-point`, `commitment`, `pricing`, `security`, `competitive`, `risk`, `legal`, `verbatim` — each with `aliases[]` so agent-invented variants snap to canonical:

```jsonc
{ "canonical_tag": "commitment", "label": "Commitment",
  "description": "Something we promised a customer. Quote verbatim; never restate.",
  "aliases": ["commitments", "promise", "promised", "we-committed"] }
```

### 1.3 Relations describe the business

Replace the foreign-key set. Every entry must pass the traversal test.

```jsonc
{ "typeName": "champion_of", "category": "role",
  "allowedFromTypes": ["contact"], "allowedToTypes": ["deal", "company"],
  "inverseType": "championed_by", "defaultWeight": 0.9,
  "examples": ["Sarah Chen is the internal champion on the Acme renewal"] }
```

Core set: `works_at` (adopt the system name; delete `belongs_to`), `reports_to`, `previously_worked_at`, `participated_in`, `champion_of`, `economic_buyer_of`, `blocker_on`, `introduced_by`, `competitor_in`, `subsidiary_of`. Structural relations that only mirror foreign keys are removed.

### 1.4 New: graph rules manifest

`manifests/core/graph-rules/graph-rules.json`, applied by a new `apply-graph-rules.ts` via `client.v1_1.memory.graph.batchCreateRules`, mirroring the existing apply-* pattern (dry-run support, fail-soft, counts in the result). Also expose `inheritSystemRules` in a settings block so an org can opt out of built-ins.

```jsonc
{ "sourceEntityType": "contact", "propertyName": "previous_company_domain",
  "relationType": "previously_worked_at", "targetEntityType": "company",
  "resolveBy": ["websiteUrl"], "normalize": "domain",
  "allowStub": true, "confidence": 0.8 }
```

### 1.5 Round-trip

`sync-manifests.ts` gains `graph-rules` as a filter value and pulls doc-type extended fields back down, so an org edited in the web app can be re-exported to manifests.

---

## Component 2 — Document layer

### 2.1 `src/core/lib/documents.ts`

Sibling to `persist.ts`, same conventions: fail-soft, logged, no throw into operation code.

> **Amended 2026-08-24 — these signatures target a retiring API.** Four of the
> functions below are annotated against `context.*` CRUD (`context.create`,
> `context.update({updateMode:'section'})`, `context.getSection`, `context.list`).
> That endpoint family is being **retired** in favour of the unified
> `/memory/save` + `/memory/retrieve` surface. Every one of them must be
> re-expressed against the unified endpoint before Component 2 is implemented —
> this is a correctness issue for an implementer, not a style preference.
>
> The unified surface already carries the needed primitives: `shape:'document'`
> for creation, and retrieval via `sources:{documents:true}` with `mode:'fetch'`
> taking `documentIds`/`sectionIds`. **Unverified:** whether
> `sectionHeader`/`updateMode`/`targetIds` — currently reachable through the
> dispatcher's pass-through — are the intended long-term section-merge mechanism
> on the unified surface. `mergeIntoDossier` and `readDossierSection` depend
> entirely on that answer, and the "roll up by section-merge" argument depends on
> them. Confirm before implementing, not after.

```ts
loadDocumentTypes(): Promise<Map<string, DocumentTypeManifest>>   // manifest, cached per process
buildExtractionPrompt(docType, corpus, priorEncounter?): string   // section schema → prompt
parseSections(markdown, docType): { sections, missingRequired[] }  // enforce the contract
createEncounter(opts): Promise<{ documentId } | null>              // context.create + recordIds[]
mergeIntoDossier(companyId, sectionHeader, content, note): Promise<boolean>
                                                                   // context.update updateMode:'section'
readDossierSection(companyId, header): Promise<string | null>       // context.getSection
listEncounters(recordId, since?): Promise<EncounterRef[]>           // context.list({type, recordId})
projectToProperties(encounter, docType): Record<string, unknown>    // section → typed property map
projectToRelations(encounter): DeclaredRelation[]                   // ## Participants → edges
projectToTasks(encounter): SaveRecordInput[]                        // ## Action items → tasks
distillAtoms(encounter): string                                     // ≤8 bullets for shortform save
```

Design constraints: `documents.ts` never calls `client.ai.prompt()` — prompt construction is pure, execution belongs to the operation. Parsing is pure and unit-testable without network. Every projection function is pure: `(encounter, docType) → data`, no I/O.

### 2.2 `ingest.corpus` (new operation)

The flagship. `category: "sync"`, `status: "live"`, `idempotent: true`, `cost: "medium"`, `run_mode: "manual"`.

Input: `{ records?, filter?, docType?, dryRun }` — honours the dispatcher preload contract like every other operation. `cost: "high"` (one full-corpus LLM pass), tier configurable.

**Document naming is the idempotency key.** Every encounter is named `encounter-<sourceId>` — deterministic, so an exact lookup replaces tag-search, and a re-run finds its own prior output. Dossiers are `dossier-<companyDomain>`. This is the whole re-ingest story: same source, same name, `context.update` instead of `create`.

Sequence per corpus item:
1. Look up `encounter-<sourceId>`. If it exists and the doc-type version is unchanged, skip. If the doc-type's section schema has changed, re-extract and update — the document is the source of truth, so re-extraction is safe and re-projection follows.
2. `client.ai.prompt()` with the section-schema prompt, plus the prior encounter's `## Open questions` and `## Action items` for delta detection.
3. `parseSections`. **Missing required sections on a `constraint_level: "hard"` doc-type quarantine the item** — tag `needs-review`, skip all projections, report it. On `soft`/`reference`, log and continue with what parsed. Never produce half-projections from a half-document.
4. `createEncounter` (or update) with `recordIds: [contact, company, deal]` and tags from the doc-type's section tags.
5. `setProperties(target, projectToProperties(...))` carrying `relations: await validateRelations(type, projectToRelations(...))` — reusing the existing registry validation in `graph.ts`, unchanged.
6. `saveRecords("task", "tasks", projectToTasks(...))`.
7. `memory.save({ shape:'shortform', content: distillAtoms(...), tier:'basic', tags:['encounter', 'doc:<id>'] })`.

Failure policy: steps 5–7 are independent projections. A failure in one is logged and does not abort the others; the result reports per-projection counts. The document is written before any projection, so a partial run is always re-projectable.

**Declared metrics** (written to `operation-runs`, and the source of every number in the Component 4 comparison — no hand-counting): `corpus_chars`, `extraction_tokens`, `documents_written`, `properties_projected`, `edges_written`, `tasks_created`, `atoms_written`, `quarantined`.

### 2.3 `brief.roll-up-account` (new operation)

Reads all encounters for a company since the dossier's last update, merges section-by-section via `context.update({ updateMode: 'section' })`, and writes `## Deltas` by comparing against the current dossier content. `historyNote` records the run id, so `context.history` becomes an audit trail. Never regenerates the whole document — merge only, so human edits survive.

Concurrent roll-ups of the same dossier will race; `context.update` has no `expectedVersion`. **Accepted:** last-writer-wins per section, made visible by `historyNote`. Section-scoped merges make collisions narrow, and the dispatcher runs one operation per record. Documented, not engineered around.

### 2.4 Two retrofits only

- **`generate.mutual-action-plan`** → a `mutual_action_plan` document with `recordIds`, section-updated as the deal moves. Adds `plan_staleness_days` derived from `context.history`, making **document decay a measurable risk signal** — something no property can express. This is the retrofit with the strongest argument.
- **`generate.proposal`** → persisted as a `proposal` document with `commitment`-tagged sections, plus a `guidelines/commitment-policy.md` rule: *when generating customer-facing content, retrieve `types:['proposal','encounter_record']` + `tags:['commitment']` for this record and quote; never restate.*

`report.win-loss`, `generate.outreach-sequence`, `generate.meeting-brief`, and `analyze.call-summary` are **explicitly deferred**. They repeat the same argument and each adds maintenance surface. `generate.meeting-brief` is the natural next one because it demonstrates O(n) atom recall becoming O(1) document read.

`sync.call-transcripts-bulk` **keeps its shape and gets its API modernised** (see Component 0.1): the deprecated v1 `memorizeBatch` / `extractMemories` call becomes `client.v1_1.memory.import({ propertyMappings[].extract })`. Same operation name, same input, same output, same atomising behaviour — it remains one half of the comparison, now as a fair one. Its header comment gains a pointer to `ingest.corpus` and to the comparison document, and it declares itself superseded per Component 0.3.

### 2.5 Privacy, deletion, and visibility

Encounter records hold **verbatim customer speech** and contract terms — the most sensitive data this repo touches, and a data location that today's erasure flow does not know about. Three rules, and they ship *with* Component 2, not after it:

1. **Erasure covers documents.** `docs/PRIVACY.md` and the GDPR/CCPA flow in `memorization-strategy.md` currently delete records, properties, and memories. They must also delete documents by `recordId` — `deleteResource({ type: 'document' })` is the supported path. Until that is wired, do not ship `ingest.corpus`.
2. **Commitment-bearing documents are visibility-scoped.** Doc types whose sections carry the `commitment` tag are created with `visibility` set from the manifest (default `organization`; packs handling pricing or legal terms default to `adminsOnly`). One manifest field, no access-control system.
3. **Raw corpus is not stored.** `ingest.corpus` reads the transcript, writes the encounter record, and keeps no copy of the source. The encounter record's verbatim quotes are the retained subset, and they are bounded by the doc-type's `max_words`. Retention therefore follows the existing record retention window — nothing new to configure.

This is a pattern, not a compliance framework: three rules an adopter can read and extend.

### 2.6 Testing

The design was shaped to make this cheap — every projection in `documents.ts` is pure `(encounter, docType) → data` with no I/O, and `parseSections` is pure.

- **Unit, no network:** `parseSections` (including missing-required and quarantine paths), each `projectTo*`, `distillAtoms`, `buildExtractionPrompt`. This is the bulk of the coverage.
- **Golden file:** the synthetic corpus from Component 4 with a checked-in extraction fixture. Asserts the pipeline end-to-end without calling an LLM, and **produces the comparison numbers as a test artifact** rather than a hand-written README claim.
- **Live, opt-in:** one integration test behind an env guard, matching the existing `gateway-integration.test.ts` convention.

---

## Component 3 — Graph layer

### 3.1 `graph.map-buying-committee`

Reads `## Participants` across a company's encounters, infers role edges (`champion_of`, `economic_buyer_of`, `blocker_on`, `reports_to`), validates through the existing registry gate, and writes them with `evidenceDocumentIds` pointing at the encounters that justify each one. Demonstrates that **documents manufacture the graph**.

### 3.2 `graph.blast-radius`

Champion departs or a `works_at` edge goes stale → traverse `contact → company → deal` with `hops: 2`, `entityTypes: ['deal']`, `resolveIdentity: true` → flag every open deal where that contact held the only `champion_of` edge. Output: a property, a dossier section, and a task.

Impossible with properties: you would need N queries and still could not find the deals you did not know were linked.

### 3.3 Multi-threading coverage — a Level-3 enhancement of `report.pipeline-health`

Not a new operation. `report.pipeline-health` gains a graph-derived section: per open deal, distinct contacts with edges into the account, weighted by role edges; single-threaded deals surface as risk. It runs only when Level 3 is present and is skipped silently otherwise.

This is a better demonstration of the level model than another registry entry — it shows a Level 1 operation *deepening* when a higher level is adopted, which is exactly what a fork wants to see.

### 3.4 Evidence retrieval

A documented pattern, not an operation: graph query → `evidenceDocumentIds` → `mode:'fetch'` with `fetch.documentIds` → the source passage. **"Who is the economic buyer and how do we know?"** answered end-to-end. This is the demo that fuses both halves and is the closing move of the README.

### 3.5 Warm-path finding — documented, not shipped

"Who can introduce us to X?" traverses `previously_worked_at` / `introduced_by`. **Deliberately not an operation:** neither edge maps to a standard CRM field, so on a fresh install the traversal returns nothing. A flagship demo that is empty on day one is worse than no demo. It ships as a worked pattern in `DOCUMENTS-AND-GRAPH.md`, including where the underlying data has to come from.

### 3.6 Not adopted

Channel B (`collectionGraph`) is provisioned via graph rules but left **off by default** — it is async and separately billed. Channel C (`smartGraph`) is documented with a cost note and left off. The repo's position: declared edges from documents first, inference second. A guideline explains when each earns its cost.

---

## Component 4 — The lead-facing layer

**This is the point. Components 1–3 exist to make it true.**

### 4.1 The side-by-side comparison

`examples/comparison/` holds a synthetic corpus — six meeting transcripts and one contract for a fictional account — run through both paths, **with both sets of outputs committed to the repo.** A prospect reads it without an API key, a Personize account, or a CRM.

```
examples/comparison/
  README.md              the five questions and both answers
  corpus/                6 transcripts + 1 contract  (clearly labelled SYNTHETIC)
  path-a-atomised/       ~1,200 atoms, as sync.call-transcripts-bulk produces them
  path-b-structured/     7 encounter records + 1 dossier + 14 edges + 9 tasks
```

The five questions, chosen so Path A fails visibly and for a *different reason each time*:

| Question | Why atoms fail |
|---|---|
| What did we commit to on pricing? | paraphrased — the number drifted |
| Which objection did we never answer? | the pair was split; the response half is an unrelated fact |
| Has their timeline moved? | both states stored, the delta stored nowhere |
| Who is the economic buyer, and how do we know? | no edge, no evidence |
| What is outstanding from meeting 3? | 12 near-duplicate shards, no owner, no due date |

Alongside each: token counts, atom counts, and cost per ingest and per query. The comparison must be **fair** — it includes what Path A does better (cross-account semantic discovery before curation) so it reads as engineering, not advocacy.

**Synthetic-data rule:** every file in `corpus/` carries a header marking it synthetic and generated for demonstration. No realistic-looking customer transcripts without that label.

### 4.2 Industry packs — breadth without more operations

Breadth comes from manifests, not operations. Adding operations narrows the audience: a legal-ops lead who opens the repo and sees `score.icp-fit` concludes "sales tool" and leaves.

```
manifests/packs/<industry>/
  collections/        typed properties the business wants to learn
  document-types/     section schema that produces them   ← one contract with collections
  document-tags/      content semantics + aliases
  graph-relations/    business relations
  graph-rules/        property → edge inference
```

| Pack | Document shape | Graph shape |
|---|---|---|
| `sales` (default) | Encounter Record — pains · claims · offers · action items | `champion_of` · `economic_buyer_of` · `reports_to` |
| `support` | Incident Record — impact · timeline · root cause · SLA commitments | `caused_by` · `affects` · `escalated_to` |

Two packs, not three. Two are enough to prove the swap; each additional one is surface to maintain. A `contracts` pack is deliberately left as a **written guide only** — obligation extraction is the example most likely to be read as legal advice, and a synthetic contract convincing enough to demo is the one most likely to be mistaken for real. The customer's AI authoring the third pack from that guide **is** the extensibility proof.

Same `ingest.corpus`, same `brief.roll-up-account`, same `graph.blast-radius` — **zero operation code changes.** A pack declares its own projection targets in its doc-type manifest, so `projectToTasks` writes wherever the pack points it. (The honest bound: if a pack needs a projection *kind* that does not exist yet — something other than properties, relations, tasks, or atoms — that is new code. Two packs is partly how we find out.) `setup.apply` gains `--pack <name>`; packs layer over `manifests/core/`.

Collections and document types must be co-designed within a pack — section names map to property names — so a pack is one coherent bundle rather than four loose manifests.

### 4.3 Teaching layer

- `AGENTS.md`: a **corpus protocol** section mirroring the existing edge protocol — never `shortform` a corpus; run `ingest.corpus`; project, don't re-extract. Rewrite the edge-protocol section to reference real operations now that they exist.
- `docs/DOCUMENTS-AND-GRAPH.md`: the four-layer model, when each shape is right, the projection contract, the honest case for atoms.
- `guidelines/commitment-policy.md`: quote verbatim from `commitment`-tagged sections; never restate.
- `guidelines/corpus-ingestion.md`: when `ingest.corpus` vs `sync.call-transcripts-bulk` vs plain `memory_save`.
- `skills/solution-architect/references/`: extend `customization-guide.md` and `new-operation-guide.md` with pack authoring.
- README: lead with the comparison, then the pack swap, then the evidence demo.

---

## Operation impact map

| Tier | Operations | Action |
|---|---|---|
| **New** | `ingest.corpus`, `brief.roll-up-account` (L2); `graph.map-buying-committee`, `graph.blast-radius` (L3) | build |
| **Retrofit** | `generate.mutual-action-plan`, `generate.proposal` | convert to documents |
| **Enhanced** | `report.pipeline-health` | gains a graph section when L3 is present |
| **API-modernised only** | `sync.call-transcripts-bulk` | v1 → v1.1; shape unchanged; half of the comparison |
| **Deferred** | `report.win-loss`, `generate.outreach-sequence`, `generate.meeting-brief`, `analyze.call-summary` | same argument, more surface |
| **Untouched** | the remaining 21 | out of scope |

Registry goes from 29 to **33** operations. Two candidates were cut on merit — `graph.find-warm-path` (empty on a fresh install) and `graph.coverage-score` (folded into `report.pipeline-health`) — not to hit a number.

Every operation today is **record-scoped** — hand it a contact, do a thing. The `graph.*` operations are the first **neighbourhood-scoped** ones. That is the one-sentence case for the graph, and the docs should say it.

---

## Verify before build

Resolve these against the live API before implementation. Each has a fallback, so none blocks the design.

1. *(Informational, not blocking.)* **Does `enrich:true` on `shape:'document'` emit zero atoms or few?** The main path projects and never calls `enrich`, so this only affects how accurately `DOCUMENTS-AND-GRAPH.md` describes the one-call alternative.
2. **Does `context.create` accept `recordIds` for records that do not exist yet?** *Fallback:* resolve or upsert stubs first.
3. **Does `context.update({updateMode:'section'})` create a missing section or fail?** Determines dossier bootstrap logic. *Fallback:* create the dossier with all headers empty on first write.
4. **Does the doc-type API accept every extended field, and are `is_builtin` types truly unpatchable (404)?** *Fallback:* send the accepted subset, log skips.
5. **Does `graph.batchCreateRules` enforce a 25-item cap, and is it idempotent on re-apply?** Determines chunking in `apply-graph-rules.ts`.
6. **Does `evidenceDocumentIds` populate on Channel-A declared edges, or only on inferred ones?** If declared edges carry no evidence, §3.5 needs a tag-based fallback linking edge to document.
7. **Is `v1_1.memory.retrieve` available to a typical customer org?** `src/core/lib/recall.ts:11-13` documents that it is gated by `UNIFIED_RETRIEVE_V1_ORG_ALLOWLIST`, which is why the repo uses top-level `client.retrieve` everywhere. **Every graph read operation in Component 3 depends on it** (`sources.graph` exists only on the unified retrieve). *Fallbacks, in order:* get the allowlist lifted for customers of this repo; or gate the `graph.*` operations behind a `unifiedRetrieve` capability in `config.ts` so they hide cleanly (the existing `requires` mechanism); or read edges via `mode:'fetch'` + `edgeIds`, which loses traversal. **Resolve this first — it decides whether Component 3 is shippable.**
8. **Has the v1 sunset (2026-07-15) already broken `sync.call-transcripts-bulk`?** Run it against a live org before anything else.

---

## Non-goals

- Changing the shape or behaviour of `sync.call-transcripts-bulk`. Its API is modernised; its atomising behaviour is kept deliberately.
- Deprecating, removing, or breaking any existing operation. Level 1 stays supported and correct.
- Changing any command, flag default, or required environment variable.
- Adding CRM writeback fields. The 22-field table is frozen.
- Retrofitting all Tier-A operations.
- Enabling Channel B or C by default.
- A UI. The artifacts are Markdown in the repo and documents in Personize.
- Real customer data of any kind in `examples/`.

---

## Success criteria

1. A document write exists in `src/core/operations/` — the registry's promise is kept.
   *(Amended 2026-08-24: the original criterion grepped for `context.create`. That
   endpoint family is being retired; the check must target the unified
   `shape:'document'` save instead. Grepping for the retiring symbol would now
   pass only if the implementation were written against the wrong API.)*
2. An engineer reads `examples/comparison/README.md` with no account and understands the argument in under two minutes.
3. `setup.apply --pack support` produces a working vertical with **zero operation code changed**.
4. `graph.blast-radius` answers a question no property query can, in one call.
5. "Who is the economic buyer and how do we know?" resolves to a quoted passage in a named document.
6. Atom volume per meeting drops from ~200 to ≤10, measured from `operation-runs` metrics — and a named cross-account query (`"which accounts raised SOC2 audit cost?"`) still returns the expected accounts from curated atoms alone.
7. A customer's AI can author a fourth pack from the guide alone.
8. **No deprecated Personize API call remains anywhere in `src/`.**
9. A fork pulling these changes sees **zero behaviour change** until it opts into a level; every existing command produces the same result it did before.
10. An agent in a fork can run `setup diff --level 2`, understand what it lacks, and adopt it without human help.
11. Every recorded onboarding step in README "Getting started in 90 seconds" still executes verbatim.

---

## Sequencing

0. **Deprecated-API fix + Verify items 7 and 8** — ships on its own, independent of everything below. Item 8 may already be a live outage; item 7 decides whether Component 3 is buildable at all.
1. **Levels, `supersedes`, `setup diff --level`** (Component 0.2–0.4) — small, and every later component declares against it.
2. **Manifest & setup upgrade** (Component 1) — no new concepts, unblocks everything.
3. **Document layer** (Component 2) — `documents.ts`, `ingest.corpus`, `brief.roll-up-account`, two retrofits.
4. **Graph layer** (Component 3) — depends on 3, since encounters manufacture the interesting edges. Gated on Verify item 7.
5. **Lead-facing layer** (Component 4) — comparison, packs, docs.

Steps 0 and 1 are independently shippable and carry no risk to existing users. Steps 2 and 3 are specced and planned together: the manifest schema is defined by what the pipeline consumes. The documentation audit (Component 0.6) is not a final step — each file is updated in the step that makes its content true.

---

## Amendment — 2026-08-24

This spec was written on 2026-08-06. Since then the backend shipped a capability
the spec could not assume, and one of the spec's own factual premises turned out
to be wrong. The four-layer model, Component 0 (levels/compatibility),
Component 1 (manifest widening) and Component 4 (comparison/packs) survive
intact and remain the bulk of this design's value. **Components 2 and 3 need a
re-review before implementation planning.** The Phase A plan is unaffected and
can proceed independently — it touches none of this.

### What shipped

`options.extractProperties` — gateway **0.6.11** (2026-08-08); current release
**0.7.1**. On `POST /memory/save` with `shape:'document'`, plus
`options.collectionIds:[…]` (max 5) and a record target
(`recordId|email|websiteUrl|customKey`). Extraction is **declared, not scored**.

**Availability is per-surface, and the unified endpoint is the gap.** SaaS and
the gateway are built from the same source but do not share these handlers, so
support differs by surface:

| Surface | `extractProperties` | Gating |
|---|---|---|
| SaaS `/memory/save` (`shape:'document'`) | works | `FEATURE_DOC_PROPERTY_EXTRACTION` (SaaS default **off**), inside the `DOCUMENT_NEW_STORE_ENABLED` branch of the SaaS `contextSaveHandler` |
| Gateway `/context/save` | works | `FEATURE_DOC_PROPERTY_EXTRACTION` only — the gateway sets it **on** (`gateway-config.ts:147`) and its own handler never consults `DOCUMENT_NEW_STORE_ENABLED` |
| **Gateway `/memory/save`** | **silently dropped** | — |

The gateway has its **own** `handleContextSave` (`gateway-context.controller.ts:77`,
flag checked at `:188`), separate from the SaaS controller. But
`gateway-memory.controller.ts` enumerates the fields it threads through to the
service and **`extractProperties` is not among them** (zero occurrences), so a
document save through the gateway's unified endpoint returns
`propertiesExtracted: 0` with no error. The file even carries a comment about
bringing the surface "to parity instead of silently dropping" fields — this one
was missed.

That matters because the unified endpoint is the intended long-term surface. A
Private client written against `/memory/save` gets a silent no-op today;
`/context/save` works but is the surface being retired. **Wiring
`extractProperties` through the gateway's `/memory/save` is therefore a
prerequisite for any Private client that targets the unified endpoint.**

Clients must distinguish three outcomes, not two: `status:'ok'`,
`status:'failed'`, and **no `propertyExtraction` key at all** (feature off, or
the request took a path that never runs extraction).

Verified behaviour, from source and from a live 0.7.0 gateway:

- **It is synchronous.** Extraction is awaited inline and the result returns in
  the same response. There is no job id and no polling.
- **Extraction failure never fails the request.** The document is already
  committed, so the response is **HTTP 200** with the real outcome in
  `data.propertyExtraction.status` — `'ok' | 'skipped' | 'failed'`. **Any client
  that treats 200 as success will silently record writes that never happened.**
  Whoever implements `ingest.corpus` must branch on that field.
- **Document saves require an LLM key**, unlike the model-free property path.
- `shape:'document'` additionally requires `name` and `documentType`.

### What was already wrong before it shipped

The original "Why projection beats `enrich`" argument attributed scored,
thresholded property extraction to `options.enrich`. `enrich` maps to
`aiExtraction`, which rewrites document content and derives retrieval metadata;
it never wrote typed properties. The scoring cited belongs to the unrelated
shortform/memorizePro path. That section has been rewritten in place against the
real competitor — see "Why projection beats native extraction".

### Graph extraction is not available on the document path

`document-property-extraction.ts` passes `smartGraph: false` with the comment
*"v1 emits no graph edges from this path"*, and a test pins it. This is a
deliberate v1 scope decision, not a gap. **Declared** `relations[]` do ride the
same save, synchronously and free of extra charge.

The practical consequence, which sharpens Component 3:

- **Self-generated content** — research briefs, call summaries, anything an agent
  in this repo authored — needs no server-side extraction. The agent that wrote
  the text already knows the entities it found and can emit them as declared
  `relations[]` on the same save. Paying a second LLM pass to re-discover
  entities from text we just generated costs more and is less accurate.
- **Third-party artifacts** — PDFs, contracts, transcripts we did not author —
  are where nothing can be declared in advance, and are therefore the real
  justification for server-side graph extraction. That is a backend backlog item,
  and the machinery already exists one path over (`runExtraction` accepts
  `smartGraph`), but it is **not** a flag flip: `smartGraph` only takes effect
  inside `extraction.service.ts`'s `if (input.freeformEnabled)` branch, and the
  document path sets `freeformEnabled: false`. Passing `smartGraph: true` today
  would be a complete no-op — the per-collection extraction request has no
  mentions machinery at all. This is real design work, not plumbing.

Component 3 should be planned on declared edges only. Nothing in it should block
on backend graph extraction.

### Open questions the owner must resolve before Component 2

1. **Is `enrich` a comparison point at all?** Now that its real behaviour is
   understood, it may belong in content-authoring guidance rather than the
   corpus-ingestion decision rule.
2. **`extractProperties` vs hand-rolled `projectToProperties` — which is
   canonical for `ingest.corpus`?** Most likely per-collection rather than
   global, driven by a `mode: 'declared' | 'native'` switch on the manifest's
   `projections` block. This changes `documents.ts`'s API surface and must be an
   explicit decision.
3. **`context.*` retirement.** Every function signature in §2.1 targets the
   retiring surface and needs a unified-endpoint replacement. Specifically
   unverified: whether `sectionHeader`/`updateMode`/`targetIds` are the intended
   long-term section-merge mechanism. `mergeIntoDossier` and `readDossierSection`
   — and therefore the whole roll-up-by-section-merge argument — depend on that
   answer.
4. **The 5-collection cap** on `extractProperties` versus a doc-type projecting
   into `companies`, `contacts` and `tasks` at once. Not addressed anywhere in
   this spec.
5. **SaaS default-off.** Component 4's lead-facing demo assumes `ingest.corpus`
   works against the hosted backend, where the flag defaults off. Does the demo
   require requesting the flag, or does `ingest.corpus` need a documented
   fallback? (The document save itself appears unaffected by the flag — only the
   extraction sub-step is gated — but confirm rather than assume.)
