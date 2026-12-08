/**
 * neverBounceService.js
 *
 * Handles bulk email verification via the NeverBounce Jobs API.
 *
 * Flow per batch:
 *   1. Create a NeverBounce job with up to BATCH_SIZE unique email addresses
 *   2. Poll for completion every POLL_INTERVAL_MS ms
 *   3. Download paginated results
 *   4. Return a Map: email → { result, id } so caller can update DB records
 *
 * The package uses CommonJS exports — imported via createRequire for ESM compat.
 * SDK API notes (verified against neverbounce npm package):
 *   - Export: require("neverbounce").default  (not the top-level export)
 *   - jobs.create() uses POSITIONAL args, not an options object
 *   - create() returns { job_id, ... }  (not { id })
 *   - results item shape: { data: { email }, verification: { result } }
 *   - Pagination param: items_per_page  (not per_page)
 */

import { createRequire } from "module";
const require = createRequire(import.meta.url);
const NB = require("neverbounce");
const NeverBounce = NB.default; // NB itself is { VerificationObject, _Error, default: class }

export const BATCH_SIZE   = 10_000;  // max emails per NeverBounce job
const POLL_INTERVAL_MS    = 6_000;   // poll every 6 s
const MAX_POLLS           = 600;     // 60 min max wait
const ITEMS_PER_PAGE      = 1_000;

function getClient() {
  return new NeverBounce({ apiKey: process.env.NEVERBOUNCE_API_KEY });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Verify a batch of unique email addresses via NeverBounce Jobs API.
 *
 * @param {string[]} emails     - Unique email addresses to verify
 * @param {Function} onProgress - Called with (processed, total, jobStatus)
 * @returns {Map<string, {result: string, id: string}>}  email → verification result
 */
export async function verifyEmailBatch(emails, onProgress) {
  if (!emails.length) return new Map();

  const client = getClient();

  // ── 1. Create + auto-start job (positional args — SDK does NOT take options obj) ──
  const createRes = await client.jobs.create(
    emails.map((e) => [e]),            // input: array of rows, each row is [email]
    "supplied",                        // inputlocation
    `kestone_sync_${Date.now()}`,      // filename
    false,                             // runsample
    true,                              // autoparse
    true                               // autostart
  );

  const jobId = createRes.job_id;      // SDK returns job_id, not id
  if (!jobId) throw new Error("NeverBounce job creation returned no ID");

  // ── 2. Poll until complete ────────────────────────────────────────────────
  let polls = 0;
  while (polls < MAX_POLLS) {
    await sleep(POLL_INTERVAL_MS);
    const statusRes = await client.jobs.status(jobId);
    const processed = statusRes.total?.processed ?? 0;
    const total     = statusRes.total?.records   ?? emails.length;

    onProgress?.(processed, total, statusRes.job_status);

    if (statusRes.job_status === "complete") break;
    if (statusRes.job_status === "failed")
      throw new Error(`NeverBounce job ${jobId} failed`);

    polls++;
  }

  if (polls >= MAX_POLLS) throw new Error("NeverBounce job timed out after 60 min");

  // ── 3. Download paginated results ─────────────────────────────────────────
  const resultsMap = new Map(); // email → { result, id }

  // Fetch first page to get total_pages
  const firstPage = await client.jobs.results(jobId, { page: 0, items_per_page: ITEMS_PER_PAGE });
  const totalPages = firstPage.total_pages ?? 1;

  const extractPage = (pageData) => {
    for (const item of pageData.results ?? []) {
      // Result shape: { data: { email: "..." }, verification: { result: "valid"|... } }
      const email  = (item.data?.email ?? "").toLowerCase().trim();
      const result = item.verification?.result ?? "unknown";
      if (email) resultsMap.set(email, { result, id: String(jobId) });
    }
  };

  extractPage(firstPage);

  for (let page = 1; page < totalPages; page++) {
    const pageData = await client.jobs.results(jobId, { page, items_per_page: ITEMS_PER_PAGE });
    extractPage(pageData);
  }

  // ── 4. Clean up job (best-effort) ─────────────────────────────────────────
  try {
    await client.jobs.delete(jobId);
  } catch {
    // non-fatal — job will expire on NeverBounce's end anyway
  }

  return resultsMap;
}
