import type { CrmPassthroughResult } from "@personize/sdk";
import type { CrmId } from "../core/operations/types.js";
import type { CrmPassthroughRequest } from "./passthrough.js";

// -----------------------------------------------------------------------------
// crm-direct — customer-keyed CRM access for Personize Private.
//
// Personize Private ships without CRM connectors (hosted-only by design), so the
// Personize-brokered passthrough that hosted mode uses does not exist there. This
// module is the fallback: the same request shape, the same result shape, issued
// straight at the provider with the customer's own token — which stays inside
// their network, consistent with the private-deployment promise.
//
// Operations never import this. They call `crmPassthrough`, which picks the
// transport; the CRM-agnostic contract in the operations layer is unchanged.
// -----------------------------------------------------------------------------

export type CrmTransport = "passthrough" | "direct";

/** CRMs Personize brokers natively. `CrmId` also admits future providers. */
type NativeCrm = "hubspot" | "salesforce";

function nativeCrm(crm: CrmId): NativeCrm | undefined {
  // `CrmId` includes `(string & {})`, which defeats narrowing on the comparison —
  // the cast is safe inside the guard.
  return crm === "hubspot" || crm === "salesforce" ? (crm as NativeCrm) : undefined;
}

/** Env var an operator must set to give private mode direct access to each CRM. */
const TOKEN_ENV: Record<NativeCrm, string> = {
  hubspot: "HUBSPOT_PRIVATE_APP_TOKEN",
  salesforce: "SALESFORCE_ACCESS_TOKEN",
};

function tokenEnv(crm: CrmId): string {
  const native = nativeCrm(crm);
  return native ? TOKEN_ENV[native] : `${crm.toUpperCase()}_ACCESS_TOKEN`;
}

const PROVIDER_BASE_URL: Partial<Record<NativeCrm, string>> = {
  hubspot: "https://api.hubapi.com",
};

/**
 * Decide how a CRM call should travel. The Personize passthrough always wins when
 * it is available — a stray token in the environment must not quietly reroute a
 * hosted org's traffic (and its audit trail) around Personize.
 */
export function resolveCrmTransport(opts: {
  crm: CrmId;
  passthroughAvailable: boolean;
  token?: string;
}): CrmTransport {
  if (opts.passthroughAvailable) return "passthrough";
  if (opts.token) return "direct";
  throw new Error(
    `CRM access unavailable for "${opts.crm}" on the private gateway: Personize Private ships without CRM ` +
      `connectors, so set ${tokenEnv(opts.crm)} to let the engine reach it directly. See docs/PERSONIZE-PRIVATE.md.`,
  );
}

/** Normalize fetch Headers (or a plain Map, in tests) to a flat record. */
function headerRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const iterable = headers as { forEach?: (cb: (value: string, key: string) => void) => void } | undefined;
  iterable?.forEach?.((value, key) => {
    out[key] = value;
  });
  return out;
}

function buildUrl(baseUrl: string, path: string, query?: CrmPassthroughRequest["query"]): string {
  const url = new URL(`${baseUrl}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, String(v));
    else url.searchParams.append(key, String(value));
  }
  return url.toString();
}

/**
 * Issue a CRM request directly, with the customer's own credential.
 *
 * Returns the SDK's `CrmPassthroughResult` shape so every caller downstream
 * (crm-writeback, the provider adapters) is transport-agnostic.
 */
export async function directCrmRequest<T>(
  request: CrmPassthroughRequest & { token: string },
): Promise<CrmPassthroughResult<T>> {
  const provider = nativeCrm(request.crm);
  const baseUrl = provider ? PROVIDER_BASE_URL[provider] : undefined;
  if (!provider || !baseUrl) {
    throw new Error(
      `Direct CRM access is not implemented for "${request.crm}" yet — only HubSpot is wired for private mode. ` +
        `Hosted mode reaches ${request.crm} through the Personize passthrough as before.`,
    );
  }

  const url = buildUrl(baseUrl, request.path, request.query);
  const started = Date.now();

  const response = await fetch(url, {
    method: request.method,
    headers: {
      ...(request.headers ?? {}),
      Authorization: `Bearer ${request.token}`,
      ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    ...(request.timeoutMs ? { signal: AbortSignal.timeout(request.timeoutMs) } : {}),
  } as RequestInit);

  const text = await response.text();

  if (!response.ok) {
    // The token must never reach a log line, so the message carries only the
    // provider, status, and a bounded slice of the upstream body.
    throw new Error(`${request.crm} ${request.method} ${request.path} → ${response.status}: ${text.slice(0, 200)}`);
  }

  return {
    status: response.status,
    headers: headerRecord(response.headers),
    body: (text ? JSON.parse(text) : undefined) as T,
    meta: {
      provider,
      upstreamRequestId: null,
      durationMs: Date.now() - started,
    },
  };
}

/**
 * Send a CRM request over whichever transport this backend has.
 *
 * Kept separate from `crmPassthrough` so the routing decision is testable without
 * a live SDK client or process env: the caller supplies the passthrough as a thunk.
 */
export async function routeCrmRequest<T>(
  request: CrmPassthroughRequest,
  deps: {
    passthroughAvailable: boolean;
    token?: string;
    viaPassthrough: () => Promise<CrmPassthroughResult<T>>;
  },
): Promise<CrmPassthroughResult<T>> {
  const transport = resolveCrmTransport({
    crm: request.crm,
    passthroughAvailable: deps.passthroughAvailable,
    token: deps.token,
  });

  if (transport === "passthrough") return deps.viaPassthrough();
  return directCrmRequest<T>({ ...request, token: deps.token! });
}

/** The env var that unlocks direct access for a CRM, for docs and error messages. */
export function directCrmTokenEnv(crm: CrmId): string {
  return tokenEnv(crm);
}

/** Configured direct-access token for a CRM, if the operator set one. */
export function directCrmToken(crm: CrmId): string | undefined {
  return process.env[tokenEnv(crm)] || undefined;
}
