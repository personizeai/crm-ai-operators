import { client } from "../config.js";
import { logger } from "./logger.js";

/**
 * Load a single guideline by name from Personize. Returns the guideline body
 * as a plain string, or "" if not found / unavailable.
 *
 * Operations should call this for every guideline in their `guidelines_required`
 * before acting. Missing governance is a hard failure mode for any `act.*` or
 * `generate.*` operation.
 */
interface GuidelineDoc {
  name?: string;
  slug?: string;
  value?: string;
  content?: string;
}

interface ContextSurface {
  list?: (opts: { type: string }) => Promise<unknown>;
  retrieve?: (opts: { contextNames: string[]; types?: string[] }) => Promise<unknown>;
}

/** Both surfaces return either a bare array or `{ data: [...] }`. */
function docsFrom(result: unknown): GuidelineDoc[] {
  if (Array.isArray(result)) return result as GuidelineDoc[];
  return ((result as { data?: GuidelineDoc[] } | undefined)?.data ?? []) as GuidelineDoc[];
}

export async function loadGuideline(
  name: string,
  context: ContextSurface | undefined = (client as any).context,
): Promise<string> {
  // Preferred: a deterministic by-name/id lookup (hosted GET /api/v1/context).
  try {
    const items = docsFrom(await context?.list?.({ type: "guideline" }));
    const match = items.find((item) => item.name === name || item.slug === name);
    if (match) return match.value ?? match.content ?? "";
  } catch (error) {
    logger.warn(`Guideline list lookup unavailable for '${name}'; falling back to retrieval`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // The Personize Private gateway ships no by-name document route (404 on
  // 0.6.11), and its save/retrieve paths are LLM-powered by design: documents are
  // selected by semantic routing over the query. So query it by the guideline's
  // own name and take what it routes back.
  try {
    const items = docsFrom(await context?.retrieve?.({ contextNames: [name], types: ["guideline"] }));
    if (items.length === 0) return "";

    // Prefer an exact name/slug hit when the router happens to return one, so an
    // operation's `guidelines_required` still resolves to the document it asked
    // for. Otherwise take the top-ranked result and record the substitution —
    // semantic routing is the intended behaviour here, but a run should never be
    // silent about which document actually governed it.
    const exact = items.find((item) => item.name === name || item.slug === name);
    const chosen = exact ?? items[0];
    if (!exact) {
      logger.info(`Guideline '${name}' resolved by semantic routing`, {
        requested: name,
        used: chosen.name ?? chosen.slug ?? "(unnamed document)",
      });
    }
    return chosen.value ?? chosen.content ?? "";
  } catch (error) {
    logger.warn(`Failed to load guideline '${name}'`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return "";
}

/**
 * Load multiple guidelines in parallel. Returns a map of name → body.
 * Missing guidelines have value "".
 */
export async function loadGuidelines(names: string[]): Promise<Record<string, string>> {
  const entries = await Promise.all(
    names.map(async (name) => [name, await loadGuideline(name)] as const),
  );
  return Object.fromEntries(entries);
}

/**
 * List the names of guidelines that came back empty from a loadGuidelines call.
 * Operations use this to fail fast when required governance is missing.
 */
export function missingGuidelines(loaded: Record<string, string>): string[] {
  return Object.entries(loaded)
    .filter(([, value]) => !value)
    .map(([name]) => name);
}
