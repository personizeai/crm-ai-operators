// -----------------------------------------------------------------------------
// sync.call-transcripts-bulk
//
// PATTERN: Bulk memorize — ~50% LLM cost saving via Bedrock Batch.
//
// Use this operation when you have a large backlog of call transcripts (100s–
// 100,000s) that need AI extraction. Instead of processing one at a time (like
// analyze.call-summary does), this operation submits ALL eligible transcripts
// in a single batch call to Personize. Personize queues them on AWS Bedrock
// Batch and fires a `memorize.batch.completed` webhook within 24 hours.
//
// Trade-off vs analyze.call-summary:
//   analyze.call-summary — results in minutes, normal cost, per-event triggered.
//   sync.call-transcripts-bulk — results in ≤24h, ~50% cost, run manually or on schedule.
//
// When to use:
//   - Initial backfill of a large call history (10k+ transcripts)
//   - Nightly batch jobs to process the previous day's calls in bulk
//   - Any time cost matters more than same-day results
//
// Requirements (enforced by Personize):
//   - Minimum 25 records (auto-falls-back to async mode if fewer)
//   - Bedrock Batch provider must be configured on the org
//   - Bulk mode requires paid plan (free-tier blocked unless flag set)
//
// KNOWN GAP — destination collection is unverified against a live org:
// v1 pinned the write destination explicitly per-property via `mapping.properties[].collectionName`
// ("Conversations"). v1.1's `ImportPropertyMapping` (see buildImportRequest below) has no
// collection field, so the destination now depends on server-side resolution nobody has
// observed. The properties this operation writes — `transcript` and `call_date` — are declared
// on the `conversations` collection (manifests/core/collections/conversations.json), while
// the mapping below declares `entityType: "contact"`. Confirm with a small two-row import
// against a live org before relying on this in production.
// -----------------------------------------------------------------------------

import { retrieveRecords } from "../../lib/recall.js";
import { client } from "../../config.js";
import { compileFilter, parseFilterInput, type Filter } from "../../lib/filter.js";
import { logger } from "../../lib/logger.js";
import type { OperationEntry } from "../types.js";
import type { ImportRequest } from "@personize/sdk";

const BULK_MIN_RECORDS = 25;
const PROCESSOR_TAG = "sync.call-transcripts-bulk";

/** One eligible corpus row, after filtering. */
export interface CorpusRow {
  contact_email: string;
  company_domain: string;
  transcript: string;
  sent_at: string;
  conversation_id: string;
}

/**
 * Bulk mode requires a Personize-enforced minimum of `BULK_MIN_RECORDS`; below
 * that, the operation falls back to async mode. Pure — extracted so the
 * threshold decision is unit-testable without a live org.
 */
export function selectExecutionMode(rowCount: number): "bulk" | "async" {
  return rowCount >= BULK_MIN_RECORDS ? "bulk" : "async";
}

/**
 * Build the v1.1 `/memory/import` request. Pure — no I/O — so the payload shape
 * is unit-testable without a live org.
 *
 * v1.1 replaces v1's `mapping.properties` object with a `propertyMappings`
 * array, renames `extractMemories` to `extract`, and moves `tier`/`dryRun`
 * under `options`. Identity resolves from the mapping that targets `email`.
 */
export function buildImportRequest(rows: CorpusRow[]): ImportRequest {
  return {
    source: "crm-ai-operators",
    mapping: {
      entityType: "contact",
      propertyMappings: [
        // Identity. Not extracted — it is a key, not prose.
        { source: "contact_email", target: { propertyName: "email" }, extract: false },
        // The corpus. `extract: true` is what produces memories and vectors.
        { source: "transcript", target: { propertyName: "transcript" }, extract: true },
        // Structured — stored verbatim, no AI.
        { source: "sent_at", target: { propertyName: "call_date" }, extract: false },
        // `conversation_id` is deliberately NOT mapped as a property: v1 never wrote it (only
        // `transcript` and `call_date`), and it is the primary key of the `conversations`
        // collection, not a contact property — stamping it here would be a net-new,
        // last-row-wins write. The field is still passed through on each row below in case it
        // carries identity meaning server-side.
      ],
    },
    rows: rows as unknown as ImportRequest["rows"],
    options: { tier: "pro" },
  };
}

// Default filter: call conversations not yet summarized.
// Adjust this filter per your CRM's data shape.
// Note: `body` non-empty check is done in code (filter.ts has no `not_empty` operator).
// To prevent re-submission after bulk completion, add a `bulk_submitted_at` date property
// to the conversations collection and filter by { bulk_submitted_at: { is_empty: true } }.
const DEFAULT_FILTER: Filter = {
  collection: "conversations",
  where: {
    type: "call",
    summary: { is_empty: true },
  },
  limit: 1000,
};

interface ConversationRow {
  contact_email?: string;
  company_domain?: string;
  body?: string;
  sent_at?: string;
  conversation_id?: string;
  type?: string;
  [key: string]: unknown;
}

export const syncCallTranscriptsBulk: OperationEntry = {
  name: "sync.call-transcripts-bulk",
  mode: "operation",
  description:
    "Bulk AI extraction from call/meeting transcripts via Bedrock Batch. ~50% LLM cost saving. " +
    "Results arrive via webhook within 24h — not immediate. Use for large backlogs or nightly batch jobs.",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",       // Dispatcher cost = one HTTP call. AI cost is ~50% cheaper via Bedrock Batch.
  run_mode: "manual", // Not triggered per-event. Run on schedule or manually for batch jobs.

  run: async (input, context) => {
    // Dispatcher may pre-load records when dispatch_mode: "batch" — avoids double-recall.
    // Fall back to own recall when invoked standalone (CLI, direct call, per-record dispatch).
    const preloaded = (input as { records?: ConversationRow[] }).records;

    let records: ConversationRow[];
    if (preloaded) {
      records = preloaded;
      logger.info("sync.call-transcripts-bulk: using pre-loaded records from dispatcher", {
        count: records.length,
      });
    } else {
      const filter = parseFilterInput(input) ?? DEFAULT_FILTER;
      const compiledFilter = compileFilter(filter);
      try {
        records = (await retrieveRecords({
          type: compiledFilter.collection,
          conditions: compiledFilter.conditions,
          logic: compiledFilter.logic,
          limit: compiledFilter.limit,
        })) as ConversationRow[];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("sync.call-transcripts-bulk: recall failed", { error: msg });
        return {
          ok: false,
          runId: context.runId,
          operation: PROCESSOR_TAG,
          dryRun: context.dryRun,
          summary: `Recall failed: ${msg}`,
        };
      }
    }

    // Filter rows: must have at least one entity identifier + non-empty transcript
    const rows: CorpusRow[] = records
      .filter((r) => (r.contact_email || r.company_domain) && r.body && r.body.trim().length > 50)
      .map((r) => ({
        contact_email: r.contact_email ?? "",
        company_domain: r.company_domain ?? "",
        transcript: r.body ?? "",
        sent_at: r.sent_at ?? "",
        conversation_id: r.conversation_id ?? "",
      }));

    logger.info("sync.call-transcripts-bulk: eligible rows", { total: records.length, eligible: rows.length });

    if (rows.length === 0) {
      return {
        ok: true,
        runId: context.runId,
        operation: PROCESSOR_TAG,
        dryRun: context.dryRun,
        summary: "No eligible call transcripts found. Nothing submitted.",
        metrics: { records_scanned: records.length, records_submitted: 0 },
      };
    }

    // Choose execution mode: bulk requires >= 25 records.
    const executionMode = selectExecutionMode(rows.length);
    if (rows.length < BULK_MIN_RECORDS) {
      logger.info(
        `sync.call-transcripts-bulk: only ${rows.length} records — falling back to async mode (bulk requires >= ${BULK_MIN_RECORDS})`,
      );
    }

    if (context.dryRun) {
      logger.info("[DRY RUN] Would submit batch memorize", {
        rows: rows.length,
        executionMode,
      });
      return {
        ok: true,
        runId: context.runId,
        operation: PROCESSOR_TAG,
        dryRun: true,
        summary: `[DRY RUN] Would submit ${rows.length} transcripts (${executionMode} mode). No API calls made.`,
        metrics: { records_scanned: records.length, records_submitted: 0, execution_mode: executionMode },
      };
    }

    // Submit the batch to Personize.
    // client.v1_1.memory.import() hits POST /api/v1.1/memory/import and returns 202 immediately.
    // The `mapping.propertyMappings` tells Personize which field is the entity identifier and
    // which fields to extract AI memories from (extract: true) vs write as structured properties
    // (false). The extraction steer that used to live in `extractionPrompt` now lives on the
    // conversations collection's transcript-carrying property description (v1.1 has no
    // top-level extractionPrompt) — see manifests/core/collections/conversations.json.
    let batchResult: any;
    try {
      const request = buildImportRequest(rows);
      request.options = { ...request.options, mode: executionMode === "bulk" ? "bulk" : "async" };
      batchResult = await (client as any).v1_1.memory.import(request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("sync.call-transcripts-bulk: v1.1 import failed", { error: msg });
      return {
        ok: false,
        runId: context.runId,
        operation: PROCESSOR_TAG,
        dryRun: context.dryRun,
        summary: `Batch submission failed: ${msg}`,
        metrics: { records_scanned: records.length, records_submitted: 0 },
      };
    }

    const eventId = batchResult?.data?.eventId ?? batchResult?.eventId ?? "unknown";
    const trackingId = batchResult?.data?.trackingId ?? batchResult?.trackingId ?? "unknown";

    logger.info("sync.call-transcripts-bulk: batch submitted", {
      rows: rows.length,
      executionMode,
      eventId,
      trackingId,
    });

    // The webhook `memorize.batch.completed` fires when extraction finishes (≤24h for bulk).
    // Job details are captured in metrics below and persisted to operation-runs automatically.

    const eta = executionMode === "bulk" ? "within 24 hours" : "within minutes";
    return {
      ok: true,
      runId: context.runId,
      operation: PROCESSOR_TAG,
      dryRun: context.dryRun,
      summary:
        `Submitted ${rows.length} transcripts for AI extraction (${executionMode} mode). ` +
        `Results ${eta} via webhook. eventId=${eventId}.`,
      metrics: {
        records_scanned: records.length,
        records_submitted: rows.length,
        execution_mode: executionMode,
        batch_event_id: eventId,
        batch_tracking_id: trackingId,
      },
    };
  },
};
