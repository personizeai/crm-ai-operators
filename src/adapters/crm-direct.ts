import type { CrmPassthroughResult } from "@personize/sdk";
import type { CrmId } from "../core/operations/types.js";
import type { CrmPassthroughRequest } from "./passthrough.js";

// -----------------------------------------------------------------------------
// crm-direct — customer-keyed CRM access for Personize Private.
//
// Personize Private ships without CRM connectors (hosted-only by design), so the
// Personize-brokered passthrough that hosted mode uses does not exist there. This
// module is the fallback: the same request shape, the same result shape, issued
// straight at the provider with the customer's own credential — which stays
// inside their network, consistent with the private-deployment promise.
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

/**
 * What each provider needs to be reached directly.
 *
 * HubSpot is one long-lived private-app token. Salesforce needs the org's own
 * instance host plus either a connected app's client credentials (preferred — the
 * engine mints and refreshes its own short-lived tokens) or a pre-issued access
 * token for orgs that mint one out of band.
 */
export type DirectCrmCredentials =
  | { kind: "hubspot"; token: string }
  | {
      kind: "salesforce";
      instanceUrl: string;
      accessToken?: string;
      clientId?: string;
      clientSecret?: string;
    };

/** Env vars an operator sets to give private mode direct access to each CRM. */
const CREDENTIAL_ENV: Record<NativeCrm, string> = {
  hubspot: "HUBSPOT_PRIVATE_APP_TOKEN",
  salesforce: "SALESFORCE_INSTANCE_URL + (SALESFORCE_CLIENT_ID/SALESFORCE_CLIENT_SECRET or SALESFORCE_ACCESS_TOKEN)",
};

function credentialEnv(crm: CrmId): string {
  const native = nativeCrm(crm);
  return native ? CREDENTIAL_ENV[native] : `${crm.toUpperCase()}_ACCESS_TOKEN`;
}

/**
 * Read direct-access credentials for a CRM out of the environment.
 *
 * Returns undefined when the set is incomplete — a Salesforce instance URL with
 * no way to authenticate is not usable, and pretending otherwise just moves the
 * failure to the first request.
 */
export function resolveDirectCredentials(
  crm: CrmId,
  env: Record<string, string | undefined> = process.env,
): DirectCrmCredentials | undefined {
  if (crm === "hubspot") {
    const token = env.HUBSPOT_PRIVATE_APP_TOKEN;
    return token ? { kind: "hubspot", token } : undefined;
  }

  if (crm === "salesforce") {
    const instanceUrl = env.SALESFORCE_INSTANCE_URL?.replace(/\/+$/, "");
    if (!instanceUrl) return undefined;

    const accessToken = env.SALESFORCE_ACCESS_TOKEN;
    const clientId = env.SALESFORCE_CLIENT_ID;
    const clientSecret = env.SALESFORCE_CLIENT_SECRET;

    if (clientId && clientSecret) return { kind: "salesforce", instanceUrl, clientId, clientSecret };
    if (accessToken) return { kind: "salesforce", instanceUrl, accessToken };
    return undefined;
  }

  return undefined;
}

/**
 * Decide how a CRM call should travel. The Personize passthrough always wins when
 * it is available — a stray credential in the environment must not quietly
 * reroute a hosted org's traffic (and its audit trail) around Personize.
 */
export function resolveCrmTransport(opts: {
  crm: CrmId;
  passthroughAvailable: boolean;
  credentials?: DirectCrmCredentials;
}): CrmTransport {
  if (opts.passthroughAvailable) return "passthrough";
  if (opts.credentials) return "direct";
  throw new Error(
    `CRM access unavailable for "${opts.crm}" on the private gateway: Personize Private ships without CRM ` +
      `connectors, so set ${credentialEnv(opts.crm)} to let the engine reach it directly. ` +
      "See docs/PERSONIZE-PRIVATE.md.",
  );
}

// ---- Salesforce token handling ---------------------------------------------

/** Cached client-credentials tokens, keyed per org + connected app. */
const salesforceTokens = new Map<string, { token: string; expiresAt: number }>();

/**
 * Salesforce sessions expire on an org-configured timeout and the client-
 * credentials response does not say when. Re-minting every 30 minutes keeps the
 * call volume trivial; the 401-refresh path in `directCrmRequest` is what
 * actually guarantees correctness if an org's timeout is shorter.
 */
const SALESFORCE_TOKEN_TTL_MS = 30 * 60 * 1000;

/** Acquire a bearer token for Salesforce, minting and caching one if needed. */
export async function salesforceAccessToken(
  credentials: Extract<DirectCrmCredentials, { kind: "salesforce" }>,
  opts: { forceRefresh?: boolean } = {},
): Promise<string> {
  if (credentials.accessToken) return credentials.accessToken;

  if (!credentials.clientId || !credentials.clientSecret) {
    throw new Error(
      "Salesforce direct access needs SALESFORCE_CLIENT_ID + SALESFORCE_CLIENT_SECRET (or SALESFORCE_ACCESS_TOKEN).",
    );
  }

  const cacheKey = `${credentials.instanceUrl}|${credentials.clientId}`;
  const cached = salesforceTokens.get(cacheKey);
  if (!opts.forceRefresh && cached && cached.expiresAt > Date.now()) return cached.token;

  const response = await fetch(`${credentials.instanceUrl}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    }).toString(),
  });

  const text = await response.text();
  if (!response.ok) {
    // Salesforce puts the actionable part in error/error_description; a bare
    // "400" sends the operator hunting through connected-app settings blind.
    let detail = text.slice(0, 200);
    try {
      const parsed = JSON.parse(text) as { error?: string; error_description?: string };
      if (parsed.error) detail = `${parsed.error}: ${parsed.error_description ?? ""}`.trim();
    } catch {
      // Non-JSON error body — the raw slice is the best we have.
    }
    throw new Error(`Salesforce token request failed (${response.status}): ${detail}`);
  }

  const token = (JSON.parse(text) as { access_token?: string }).access_token;
  if (!token) throw new Error("Salesforce token response contained no access_token.");

  salesforceTokens.set(cacheKey, { token, expiresAt: Date.now() + SALESFORCE_TOKEN_TTL_MS });
  return token;
}

// ---- request issuing --------------------------------------------------------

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

function baseUrlFor(credentials: DirectCrmCredentials): string {
  return credentials.kind === "hubspot" ? "https://api.hubapi.com" : credentials.instanceUrl;
}

async function bearerFor(credentials: DirectCrmCredentials, forceRefresh = false): Promise<string> {
  return credentials.kind === "hubspot" ? credentials.token : salesforceAccessToken(credentials, { forceRefresh });
}

/**
 * Issue a CRM request directly, with the customer's own credential.
 *
 * Returns the SDK's `CrmPassthroughResult` shape so every caller downstream
 * (crm-writeback, the provider adapters) is transport-agnostic.
 */
export async function directCrmRequest<T>(
  request: CrmPassthroughRequest & { credentials: DirectCrmCredentials },
): Promise<CrmPassthroughResult<T>> {
  const provider = nativeCrm(request.crm);
  if (!provider) {
    throw new Error(
      `Direct CRM access is not implemented for "${request.crm}" — HubSpot and Salesforce are wired for private mode.`,
    );
  }

  const { credentials } = request;
  const url = buildUrl(baseUrlFor(credentials), request.path, request.query);
  const started = Date.now();

  const send = async (bearer: string) =>
    fetch(url, {
      method: request.method,
      headers: {
        ...(request.headers ?? {}),
        Authorization: `Bearer ${bearer}`,
        ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      ...(request.timeoutMs ? { signal: AbortSignal.timeout(request.timeoutMs) } : {}),
    } as RequestInit);

  let response = await send(await bearerFor(credentials));

  // Salesforce sessions expire on an org-configured timeout we can't see. One
  // forced re-mint turns that into a retry instead of a failed operation run.
  if (response.status === 401 && credentials.kind === "salesforce" && !credentials.accessToken) {
    response = await send(await bearerFor(credentials, true));
  }

  const text = await response.text();

  if (!response.ok) {
    // The credential must never reach a log line, so the message carries only the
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
    credentials?: DirectCrmCredentials;
    viaPassthrough: () => Promise<CrmPassthroughResult<T>>;
  },
): Promise<CrmPassthroughResult<T>> {
  const transport = resolveCrmTransport({
    crm: request.crm,
    passthroughAvailable: deps.passthroughAvailable,
    credentials: deps.credentials,
  });

  if (transport === "passthrough") return deps.viaPassthrough();
  return directCrmRequest<T>({ ...request, credentials: deps.credentials! });
}

/** The env vars that unlock direct access for a CRM, for docs and error messages. */
export function directCrmCredentialEnv(crm: CrmId): string {
  return credentialEnv(crm);
}
