import { logger } from "./logger.js";

// -----------------------------------------------------------------------------
// Gateway client — a fetch-based shim that makes the self-hosted Personize
// Private gateway (REST) look like the subset of the @personize/sdk client the
// operations use. No new dependency; translation only.
//
// The lib modules access the client structurally via `(client as any).method`
// and already fail soft when a surface is missing, so this shim implements the
// used surface and maps gateway REST responses to the shapes those callers read:
//
//   client.me()                         -> GET  /whoami
//   client.retrieve({mode,filters})     -> POST /memory/retrieve  (filter query)
//   client.memory.upsert(payload)       -> POST /memory/save      (structured, authoritative properties)
//   client.memory.update(...)           -> (arrayPush unsupported on gateway; throws → caller fails soft)
//   client.memory.retrieve({...})       -> POST /memory/retrieve  (config/record read)
//   client.memory.memorizeBatch({...})  -> POST /memory/import    (async → jobId)
//   client.collections.list()           -> GET  /collections
//   client.context.retrieve({...})      -> POST /memory/retrieve  (recordless → governance docs)
//   client.ai.prompt(opts)              -> POST /prompt
//   (client.ai.subagent is intentionally absent — capability-gated upstream)
//
// STATUS: endpoint contracts follow docs/"Personize Private" handbook v0.5.0.
// The response-shape mappings are best-effort and pending validation against a
// live gateway; everything fails soft and this module is inert unless
// PERSONIZE_MODE=private. See docs/PERSONIZE-PRIVATE.md.
// -----------------------------------------------------------------------------

export interface GatewayClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

interface GatewayHttp {
  get(path: string): Promise<any>;
  post(path: string, body: unknown): Promise<any>;
}

function makeHttp(opts: GatewayClientOptions): GatewayHttp {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${opts.apiKey}`,
  };

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      const json = text ? safeJson(text) : undefined;
      if (!res.ok) {
        throw new Error(`Gateway ${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Build a gateway-backed client structurally compatible with the SDK subset the
 * operations use. Typed loosely (returns `any`) because it stands in for the SDK
 * client at the same `(client as any).*` call sites.
 */
export function createGatewayClient(opts: GatewayClientOptions): any {
  const http = makeHttp(opts);

  return {
    // ---- identity / health ------------------------------------------------
    async me() {
      try {
        const who = await http.get("/whoami");
        return {
          success: true,
          data: {
            organization: who?.orgId ?? who?.namespace ?? who?.organization ?? "gateway",
            plan: { limits: {} },
          },
        };
      } catch (error) {
        logger.warn("gateway.me failed", { error: errMsg(error) });
        return { success: false, data: undefined };
      }
    },

    // Gateway-only: GET /version. Hosted's real SDK class has no such method,
    // so callers must guard with PERSONIZE_MODE === "private" before calling it.
    async version() {
      try {
        const res = await http.get("/version");
        return { success: true, data: { version: String(res?.version ?? "") } };
      } catch (error) {
        logger.warn("gateway.version failed", { error: errMsg(error) });
        return { success: false, data: undefined };
      }
    },

    // ---- filtered record query (recall.ts) --------------------------------
    // recall.ts calls client.retrieve({ mode: "filter", filters }) and reads
    // res.records + res.pagination.totalMatched. The gateway wants the filter
    // fields nested under `filters` — which is exactly what recall.ts already
    // sends — so pass them straight through.
    async retrieve(payload: { mode?: string; filters?: unknown }) {
      try {
        const resp = await http.post("/memory/retrieve", { filters: payload.filters });
        const records = resp?.records ?? resp?.data ?? [];
        return {
          records,
          pagination: {
            totalMatched: resp?.pagination?.totalMatched ?? resp?.total ?? records.length,
          },
        };
      } catch (error) {
        logger.warn("gateway.retrieve failed", { error: errMsg(error) });
        return { records: [], pagination: { totalMatched: 0 } };
      }
    },

    // ---- memory writes / reads (persist.ts, orchestrator.ts, bulk) --------
    memory: {
      // Structured, verbatim, authoritative property write. persist.setProperties
      // sends a single payload or { items: [...] }.
      async upsert(payload: any) {
        const items: any[] = Array.isArray(payload?.items) ? payload.items : [payload];
        for (const item of items) {
          const body: Record<string, unknown> = {
            shape: "shortform",
            entityType: item.type,
            properties: item.properties,
          };
          if (item.email) body.email = item.email;
          if (item.websiteUrl) body.websiteUrl = item.websiteUrl;
          if (item.recordId) body.entityId = item.recordId;
          // Forward the collection target so the gateway writes into the right
          // collection (persist.ts resolves collectionId, else collectionName).
          if (item.collectionId) body.collectionId = item.collectionId;
          if (item.collectionName) body.collectionName = item.collectionName;
          // Gateway 0.6.12+ accepts a properties-only save (no `content`): it
          // waives the content gate, resolves identity, and writes the caller's
          // properties authoritatively with extraction skipped. On 0.6.11 and
          // earlier this 400s with "content is required" — private mode needs
          // >= 0.6.12 for property writes.
          const resp = await http.post("/memory/save", body);

          // The gateway can answer 200 and still report the save as failed — e.g.
          // it stored the row but could not embed it, so semantic retrieval would
          // miss it. persist.ts treats a resolved upsert as written, so a false
          // verdict has to become an exception rather than a silent success.
          if (resp?.success === false) {
            const detail = Array.isArray(resp?.errors) && resp.errors.length
              ? resp.errors.join("; ")
              : "gateway reported success:false with no error detail";
            throw new Error(`Gateway /memory/save reported failure for ${item.type ?? "record"}: ${detail}`);
          }
        }
        return { success: true };
      },

      // arrayPush has no gateway equivalent; fail soft (appendToProperty catches).
      async update() {
        throw new Error("memory.update (arrayPush) is not supported by the Personize Private gateway");
      },

      // Config / single-record read used by orchestrator.getOrchestratorConfig.
      async retrieve(payload: { collection?: string; filter?: unknown; limit?: number }) {
        try {
          const resp = await http.post("/memory/retrieve", {
            filters: { crmFilter: { collection: payload.collection }, ...(payload.filter ? { where: payload.filter } : {}) },
          });
          return { data: resp?.records ?? resp?.data ?? [] };
        } catch (error) {
          logger.warn("gateway.memory.retrieve failed", { error: errMsg(error) });
          return { data: [] };
        }
      },

      // Bulk memorize → gateway async import. Returns a jobId we surface as eventId.
      async memorizeBatch(payload: any) {
        const resp = await http.post("/memory/import", {
          rows: payload?.rows ?? [],
          mapping: payload?.mapping,
        });
        const jobId = resp?.jobId ?? resp?.data?.jobId ?? "unknown";
        return { data: { eventId: jobId, trackingId: jobId } };
      },

      // Async bulk memorize. `batch: true` is the per-request cost-saving flag.
      async saveBulk(payload: { items: unknown[]; batch?: boolean }) {
        const resp = await http.post("/memory/save/bulk", { items: payload.items, batch: payload.batch === true });
        return { jobId: resp?.jobId, accepted: resp?.accepted ?? 0, deduped: resp?.deduped ?? 0 };
      },

      // Job status for parked batch rows.
      async job(jobId: string) {
        const resp = await http.get(`/memory/jobs/${encodeURIComponent(jobId)}`);
        return { jobId, status: resp?.status, total: resp?.total ?? 0, done: resp?.done ?? 0, failed: resp?.failed ?? 0 };
      },
    },

    // ---- collections (persist.collectionIndex) ----------------------------
    collections: {
      async list() {
        try {
          const resp = await http.get("/collections");
          const data = (resp?.data ?? resp?.collections ?? resp ?? []) as any[];
          return { data };
        } catch (error) {
          logger.warn("gateway.collections.list failed", { error: errMsg(error) });
          return { data: [] };
        }
      },
    },

    // ---- governance docs (governance.loadGuideline / loadGuidelines) -------
    // loadGuideline calls context.list({ type: "guideline" }) and matches by
    // name/slug, so the shim MUST expose list (not just retrieve) or governed
    // operations see empty governance on the gateway.
    context: {
      // NOTE: governance lookups deliberately do NOT fail soft. An empty result
      // from a healthy gateway means "this org has no such guideline"; an empty
      // result from a transport failure would mean "run ungoverned and never say
      // so". Those must not be the same value, so transport errors propagate.
      async list(payload?: { type?: string }) {
        // Hosted context.list is GET /api/v1/context (a by-name/id lookup); the
        // gateway is queried with the same type scope server-side.
        const qs = payload?.type ? `?type=${encodeURIComponent(payload.type)}` : "";
        const resp = await http.get(`/context${qs}`).catch((error) => {
          logger.error("gateway.context.list failed — refusing to report guidelines as absent", {
            error: errMsg(error),
          });
          throw error;
        });
        const docs = (resp?.data ?? resp?.documents ?? resp ?? []) as any[];
        const data = (Array.isArray(docs) ? docs : [docs]).map((d: any) => ({
          name: d?.name ?? d?.title,
          slug: d?.slug,
          value: d?.content ?? d?.body ?? d?.value,
          content: d?.content ?? d?.body,
        }));
        return { data };
      },
      async retrieve(payload: { contextNames?: string[]; types?: string[] }) {
        const name = payload?.contextNames?.[0];
        const resp = await http.post("/memory/retrieve", { message: name }).catch((error) => {
          logger.error("gateway.context.retrieve failed — refusing to report guidelines as absent", {
            name,
            error: errMsg(error),
          });
          throw error;
        });
        // A recordless /memory/retrieve returns the unified envelope, where
        // `documents` is an object of ranked buckets — verified against a live
        // 0.6.11 gateway:
        //   { must: [...], supplementary: [...], relatedNotIncluded: [...] }
        // Treating that object as an array silently yields zero guidelines on a
        // healthy 200, so flatten the buckets that carry content. `relatedNotIncluded`
        // is deliberately skipped: the gateway lists those as *not* retrieved.
        const docs = resp?.documents ?? resp?.data ?? [];
        const flattened = Array.isArray(docs)
          ? docs
          : [...(docs?.must ?? []), ...(docs?.supplementary ?? [])];
        // Carry the document's identity through, not just its body: governance
        // prefers an exact name/slug hit over whatever the router ranked first.
        const items = flattened
          .map((d: any) => ({
            name: d?.name ?? d?.title,
            slug: d?.slug,
            value: d?.content ?? d?.body ?? d?.value,
          }))
          .filter((d: any) => typeof d.value === "string");
        return { data: items };
      },
    },

    // ---- generation (ai.ts governed prompt path) --------------------------
    // The gateway supports /prompt generation. It has no serverOutputs marker
    // extraction, so ai.ts strips serverOutputs and uses the JSON text path;
    // we return the generated text for that path to parse.
    ai: {
      async prompt(sdkOpts: any) {
        const resp = await http.post("/prompt", {
          prompt: sdkOpts?.prompt,
          context: sdkOpts?.context,
          temperature: sdkOpts?.temperature,
          maxTokens: sdkOpts?.maxTokens,
          tier: sdkOpts?.tier,
          model: sdkOpts?.model,
        });
        return {
          text: resp?.text ?? resp?.output ?? resp?.content ?? (typeof resp === "string" ? resp : ""),
          metadata: resp?.metadata,
        };
      },
      // ai.subagent intentionally omitted — subagent capability is false in
      // private mode, so subagent operations are refused before reaching here.
    },
  };
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
