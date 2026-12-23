# Signal memory

A copied job listing can stay online after the role is filled. A refreshed date can be a repost, not a new project. Two job boards repeating one advertisement are still one source. Cnvrted's hiring-signal guide tells sellers to check those things by hand before outreach: open the original page, keep the date checked, and record evidence against the hypothesis.

This demo is a small memory layer for that check. It stores each observation, keeps history when a later signal updates or contradicts an earlier one, merges the same event when it arrives from two sources, and re-checks a signal before outreach.

The listings, companies, and URLs in the seed data and eval set are synthetic.

## What it does

Postgres holds every signal with the source URL, the event date, the date checked, and the person or company it belongs to. Rows are scoped to a workspace.

When a later observation updates the same listing, the old row is marked `superseded` and linked to the new row. When a later observation closes the role, the old row is marked `closed` and linked to the closing row. The original title, body, URL, and dates stay as they were written.

When the same event arrives from another board, or the same text comes back with a newer date, the new row is stored and marked `merged` into the existing cluster. Full-text search and vector similarity are both used for that match.

Before outreach, a re-check returns one of `still_open`, `closed`, `repost`, or `unknown`, plus the stored signals and sources that led to that answer.

A stdio MCP server exposes read, add, and retire for one workspace at a time.

## Design

### Schema

`workspaces` is the tenant key.

`signals` is one row per observation:

- `source_url`, `source_name`
- `event_date` — the date on the listing or announcement
- `date_checked` — when that observation was checked
- `subject_kind`, `subject_name`, `subject_key` — person or company
- `title`, `body`, `kind`
- `observation` — `open`, `closed`, or `update`
- `status` — `open`, `superseded`, `closed`, `merged`, or `retired`
- `superseded_by`, `closed_by`, `merged_into` — links to the later row
- `cluster_id` — the canonical signal for a merged event
- `search_document` — generated `tsvector` over subject, title, and body
- `embedding` — 384-d vector from `all-MiniLM-L6-v2`

`signal_log` is append-only. Inserts, supersede, close, merge, retire, and re-check each add a log row.

Content columns are not updated after insert. Status and the link columns are the only fields that change.

### Supersede and close

An update on the same source URL writes a new open row and marks the previous open row `superseded`, with `superseded_by` pointing at the new id.

A closing observation writes a new row and marks open members of the matched cluster `closed`, with `closed_by` pointing at the closing row. The old listing text is still readable.

Retire does the same kind of status change: the row stays, `status` becomes `retired`.

### Merge

On add, the workspace is searched for earlier rows with the same `subject_key`. The query uses Postgres full-text search (`plainto_tsquery` / `ts_rank`) and cosine similarity from pgvector.

A candidate is treated as the same event when any of these hold:

- cosine similarity is at least 0.88
- full-text match and cosine similarity at least 0.78
- same normalized title and cosine similarity at least 0.70

If the new row is the same event from another URL, or the same text with a later event date, it is stored as `merged`. Two boards repeating one ad stay one cluster. A later identical copy is kept as evidence of a repost.

Different roles at the same company are left as separate open signals.

Candidate lookup uses exact cosine distance. An HNSW index is created for larger tables, but this demo turns index scans off for that lookup so a handful of rows cannot be missed by approximate search.

### Re-check

Re-check loads the signal, follows `superseded_by` or `merged_into` to the current head, and reads the cluster.

- `closed` — a closing observation is stored, or the signal was retired
- `repost` — the cluster has a later observation with a newer event date
- `unknown` — the latest `date_checked` is more than 14 days before the re-check time, or the head is not open
- `still_open` — an open observation is stored, nothing closed it, it is not a dated repost, and the last check is inside that window

The 14-day window is a demo default. Cnvrted's guide says there is no universal number of days. A stale check should come back as unknown, not as a fresh reason to write.

The outreach queue is the open canonical signals whose re-check is `still_open`. A naive baseline queues every incoming signal.

This demo re-checks stored evidence. It does not fetch live job boards.

## Embeddings

Embeddings are produced locally with `@xenova/transformers` and `Xenova/all-MiniLM-L6-v2`. The model returns a 384-d mean-pooled, L2-normalized vector. The first run downloads the model into `.cache/transformers`. No paid API key is required.

The loader asks for the unquantized weights (`quantized: false`). In this environment the default quantized ONNX file sometimes returned a different vector for the same text, which broke merge. The unquantized file stayed consistent across repeated calls.

The embedded text is `subject. title. body`.

## Run it

You need Node 20+ and Docker.

```bash
npm install
npm run setup
npm test
npm run seed
npm run eval
npm run mcp
```

`npm run setup` starts Postgres with `pgvector/pgvector:pg16` on port 54329 and applies `migrations/001_init.sql`.

Default connection string:

```
postgres://signal:signal@localhost:54329/signal_memory
```

Override it with `DATABASE_URL` if you need to. `.env.example` shows the same value. Do not commit a `.env` file.

`npm run mcp` starts the MCP server on stdio. Point an MCP client at that command, with the working directory set to the repo.

`npm run seed` loads a synthetic workspace named `demo` and a second workspace named `other`, so you can see that the same listing in another workspace is a separate row.

## MCP tools

Every tool requires `workspace_id`. Reads and writes include that id in the SQL. A signal id from another workspace is treated as missing.

**`read_memory`**

- `workspace_id` (required)
- `subject_name`, `status`, `query`, `limit` (optional)
- `recheck_signal_id` (optional) — also returns the re-check verdict and evidence

**`add_signal`**

- `workspace_id`, `source_url`, `source_name`, `event_date` (`YYYY-MM-DD`), `date_checked`
- `subject_kind` (`company` or `person`), `subject_name`
- `kind`, `title`, `body`
- `observation` (`open`, `closed`, or `update`, optional)

If the workspace does not exist yet, add creates it.

**`retire_signal`**

- `workspace_id`, `signal_id`, `reason`

## Tests

`npm test` covers:

- supersede and close keep the original text and write a history log
- the same event from two sources is merged, and a different role is not
- re-check verdicts `still_open`, `closed`, `repost`, and `unknown`
- workspace scoping, including a missing `workspace_id`
- the MCP server lists the three tools and rejects a read with no workspace

## Eval

The eval set is `eval/cases.json`. It is labeled `SYNTHETIC`. There are 14 cases and 23 incoming signals: fresh open roles, closed roles, refreshed-date reposts, two-board duplicates, stale checks, two different roles at one company, a content update, and a workspace isolation case.

The naive baseline queues every incoming signal. The memory layer queues a signal only when it is still the open canonical row and the re-check returns `still_open`.

Merge recall is the share of labeled duplicate or repost pairs whose later row was stored as `merged`. Re-check recall is the share of cases whose verdict matched the label. Latency is wall-clock time for `add_signal` and `recheck_signal` after one embedding warmup call.

## Measured results

These numbers are from `npm run eval` on a clean tree of this repo, after `npm install`, `docker compose up`, migrate, and `npm test`. The eval set is the 14 synthetic cases in `eval/cases.json` (23 incoming signals). The as-of time is `2026-12-22T00:00:00Z`. Full output is in `eval/results.json`.

| Metric | Naive baseline | Memory layer |
| --- | --- | --- |
| Signals queued for outreach | 23 | 8 |
| Stale or repeated signals that still reached the queue | 15 / 15 | 0 / 15 |
| Leak rate | 1.000 | 0.000 |
| Merge / dedupe recall | — | 4 / 4 |
| Re-check classification recall | — | 14 / 14 |

Latency on that run, after one embedding warmup of 552.94 ms:

| Call | n | mean ms | p50 ms | p95 ms |
| --- | --- | --- | --- | --- |
| `add_signal` | 23 | 10.54 | 10.02 | 13.25 |
| `recheck_signal` | 14 | 1.83 | 1.72 | 3.03 |

A later run on the same machine can move the latency numbers. The leak and recall figures above are the ones measured on that clean-tree eval.

## Limitations

The re-check reads memory. It does not open the employer's careers page.

Close detection uses an explicit `observation` field, with a small phrase check as a fallback. It will miss a quietly removed listing.

The 14-day stale window is a demo rule, not a sales rule.

Merge thresholds were set for this synthetic set. A real feed would need its own review of false merges and missed merges.

The default quantized MiniLM ONNX file was not stable enough here, so the demo loads the unquantized weights. That download is larger than the quantized file.

A repost verdict holds the cluster out of the outreach queue. That is conservative: the role might still be open, but a newer date is not treated as a new initiative.

This is a single-process demo. It is not a multi-tenant service with auth.
