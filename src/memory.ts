import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  CLOSE_SIMILARITY,
  MERGE_SIMILARITY_STRONG,
  MERGE_SIMILARITY_WITH_FTS,
  REPOST_SIMILARITY,
  STALE_AFTER_DAYS,
} from "./config.js";
import { query, vectorLiteral, withClient } from "./db.js";
import { embed, embeddingText } from "./embed.js";
import { daysBetween, looksClosed, normalizeTitle, subjectKey, toDateOnly } from "./normalize.js";
import type {
  AddResult,
  EvidenceItem,
  RecheckResult,
  SignalInput,
  SignalRow,
} from "./types.js";

type Candidate = SignalRow & {
  fts_rank: number;
  similarity: number;
  fts_match: boolean;
};

const SIGNAL_COLUMNS = `
  id, workspace_id, source_url, source_name, event_date::text, date_checked::text,
  subject_kind, subject_name, subject_key, kind, title, body, observation, status,
  superseded_by, closed_by, merged_into, cluster_id, created_at::text
`;

export async function ensureWorkspace(workspaceId: string, name?: string): Promise<void> {
  if (!workspaceId.trim()) {
    throw new Error("workspace_id is required");
  }
  await query(
    `INSERT INTO workspaces (id, name) VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [workspaceId, name ?? workspaceId],
  );
}

export async function resetWorkspace(workspaceId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("DELETE FROM signal_log WHERE workspace_id = $1", [workspaceId]);
      await client.query("UPDATE signals SET status = 'retired' WHERE workspace_id = $1", [workspaceId]);
      await client.query(
        "UPDATE signals SET superseded_by = NULL, closed_by = NULL, merged_into = NULL WHERE workspace_id = $1",
        [workspaceId],
      );
      await client.query("DELETE FROM signals WHERE workspace_id = $1", [workspaceId]);
      await client.query("DELETE FROM workspaces WHERE id = $1", [workspaceId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

function requireWorkspace(workspaceId: string | undefined): string {
  if (!workspaceId || !workspaceId.trim()) {
    throw new Error("workspace_id is required");
  }
  return workspaceId.trim();
}

async function assertWorkspaceExists(workspaceId: string): Promise<void> {
  const result = await query("SELECT 1 FROM workspaces WHERE id = $1", [workspaceId]);
  if (!result.rowCount) {
    throw new Error(`unknown workspace: ${workspaceId}`);
  }
}

function mapSignal(row: SignalRow): SignalRow {
  return {
    ...row,
    event_date: toDateOnly(row.event_date),
    date_checked: new Date(row.date_checked).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
  };
}

export async function getSignal(workspaceId: string, signalId: string): Promise<SignalRow | null> {
  const ws = requireWorkspace(workspaceId);
  const result = await query<SignalRow>(
    `SELECT ${SIGNAL_COLUMNS} FROM signals WHERE workspace_id = $1 AND id = $2`,
    [ws, signalId],
  );
  return result.rows[0] ? mapSignal(result.rows[0]) : null;
}

export async function readMemory(options: {
  workspaceId: string;
  subjectName?: string;
  status?: string;
  queryText?: string;
  limit?: number;
}): Promise<SignalRow[]> {
  const ws = requireWorkspace(options.workspaceId);
  await assertWorkspaceExists(ws);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const params: unknown[] = [ws];
  const where = ["workspace_id = $1"];

  if (options.subjectName) {
    params.push(subjectKey(options.subjectName));
    where.push(`subject_key = $${params.length}`);
  }
  if (options.status) {
    params.push(options.status);
    where.push(`status = $${params.length}`);
  }
  if (options.queryText) {
    params.push(options.queryText);
    where.push(`search_document @@ plainto_tsquery('english', $${params.length})`);
  }
  params.push(limit);

  const result = await query<SignalRow>(
    `SELECT ${SIGNAL_COLUMNS}
     FROM signals
     WHERE ${where.join(" AND ")}
     ORDER BY date_checked DESC, created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(mapSignal);
}

async function findCandidates(
  client: pg.PoolClient,
  workspaceId: string,
  subject: string,
  title: string,
  body: string,
  embedding: number[],
): Promise<Candidate[]> {
  // Exact cosine search. HNSW is present for larger tables, but a demo this small
  // should not depend on approximate neighbours.
  await client.query("SET LOCAL enable_indexscan = off");
  await client.query("SET LOCAL enable_bitmapscan = off");
  const result = await client.query<Candidate>(
    `SELECT ${SIGNAL_COLUMNS},
            ts_rank(search_document, plainto_tsquery('english', $3)) AS fts_rank,
            (search_document @@ plainto_tsquery('english', $3)
              OR search_document @@ plainto_tsquery('english', $4)) AS fts_match,
            1 - (embedding <=> $5::vector) AS similarity
     FROM signals
     WHERE workspace_id = $1
       AND subject_key = $2
       AND status IN ('open', 'closed', 'superseded')
     ORDER BY similarity DESC
     LIMIT 12`,
    [workspaceId, subject, `${title} ${body}`, title, vectorLiteral(embedding)],
  );
  return result.rows.map((row) => ({
    ...mapSignal(row),
    fts_rank: Number(row.fts_rank),
    similarity: Number(row.similarity),
    fts_match: Boolean(row.fts_match),
  }));
}

function isSameEvent(candidate: Candidate, title: string): boolean {
  const titlesMatch = normalizeTitle(candidate.title) === normalizeTitle(title);
  if (candidate.similarity >= MERGE_SIMILARITY_STRONG) return true;
  if (candidate.fts_match && candidate.similarity >= MERGE_SIMILARITY_WITH_FTS) return true;
  if (titlesMatch && candidate.similarity >= 0.7) return true;
  return false;
}

function canonicalOf(candidate: Candidate): string {
  if (candidate.status === "merged" && candidate.merged_into) return candidate.merged_into;
  if (candidate.status === "superseded" && candidate.superseded_by) return candidate.superseded_by;
  return candidate.cluster_id === candidate.id ? candidate.id : candidate.cluster_id;
}

async function insertSignal(
  client: pg.PoolClient,
  input: SignalInput,
  embedding: number[],
  fields: {
    id: string;
    status: SignalRow["status"];
    clusterId: string;
    supersededBy?: string | null;
    closedBy?: string | null;
    mergedInto?: string | null;
    observation: SignalRow["observation"];
  },
): Promise<SignalRow> {
  const result = await client.query<SignalRow>(
    `INSERT INTO signals (
       id, workspace_id, source_url, source_name, event_date, date_checked,
       subject_kind, subject_name, subject_key, kind, title, body, observation,
       status, superseded_by, closed_by, merged_into, cluster_id, embedding
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::vector
     )
     RETURNING ${SIGNAL_COLUMNS}`,
    [
      fields.id,
      input.workspaceId,
      input.sourceUrl,
      input.sourceName,
      input.eventDate,
      input.dateChecked,
      input.subjectKind,
      input.subjectName,
      subjectKey(input.subjectName),
      input.kind,
      input.title,
      input.body,
      fields.observation,
      fields.status,
      fields.supersededBy ?? null,
      fields.closedBy ?? null,
      fields.mergedInto ?? null,
      fields.clusterId,
      vectorLiteral(embedding),
    ],
  );
  return mapSignal(result.rows[0]!);
}

async function logAction(
  client: pg.PoolClient,
  workspaceId: string,
  signalId: string,
  action: string,
  relatedSignalId: string | null,
  evidence: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO signal_log (workspace_id, signal_id, action, related_signal_id, evidence)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [workspaceId, signalId, action, relatedSignalId, JSON.stringify(evidence)],
  );
}

export async function addSignal(input: SignalInput): Promise<AddResult> {
  const workspaceId = requireWorkspace(input.workspaceId);
  await assertWorkspaceExists(workspaceId);
  const observation = input.observation ?? (looksClosed(input.title, input.body) ? "closed" : "open");
  const embedding = await embed(embeddingText(input.title, input.body, input.subjectName));
  const key = subjectKey(input.subjectName);

  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      const candidates = await findCandidates(
        client,
        workspaceId,
        key,
        input.title,
        input.body,
        embedding,
      );
      const openMatches = candidates.filter(
        (candidate) => candidate.status === "open" && isSameEvent(candidate, input.title),
      );
      const bestOpen = openMatches[0];

      if (observation === "closed") {
        const target =
          bestOpen ??
          candidates.find(
            (candidate) =>
              candidate.status === "open" &&
              (candidate.similarity >= CLOSE_SIMILARITY ||
                normalizeTitle(candidate.title) === normalizeTitle(input.title)),
          );
        const id = randomUUID();
        const signal = await insertSignal(client, { ...input, workspaceId }, embedding, {
          id,
          status: "closed",
          clusterId: target ? target.cluster_id : id,
          closedBy: id,
          observation: "closed",
        });
        await logAction(client, workspaceId, id, "inserted", target?.id ?? null, {
          observation: "closed",
        });
        if (target) {
          await client.query(
            `UPDATE signals
             SET status = 'closed', closed_by = $3
             WHERE workspace_id = $1 AND cluster_id = $2 AND status = 'open'`,
            [workspaceId, target.cluster_id, id],
          );
          await logAction(client, workspaceId, target.id, "closed", id, {
            sourceUrl: input.sourceUrl,
            reason: "later closing observation",
          });
        }
        await client.query("COMMIT");
        return {
          signal,
          action: "closed",
          relatedSignalId: target?.id ?? null,
          match: target
            ? {
                ftsRank: target.fts_rank,
                similarity: target.similarity,
                usedFullText: target.fts_match,
                usedVector: true,
              }
            : undefined,
        };
      }

      if (bestOpen) {
        const laterDate = input.eventDate > bestOpen.event_date;
        const sameSource = input.sourceUrl === bestOpen.source_url;
        const nearIdentical = bestOpen.similarity >= REPOST_SIMILARITY;
        const contentChanged =
          normalizeTitle(input.title) !== normalizeTitle(bestOpen.title) ||
          input.body.trim() !== bestOpen.body.trim();

        if (sameSource && contentChanged && observation === "update") {
          const id = randomUUID();
          const signal = await insertSignal(client, { ...input, workspaceId }, embedding, {
            id,
            status: "open",
            clusterId: id,
            observation: "update",
          });
          await client.query(
            `UPDATE signals
             SET status = 'superseded', superseded_by = $3
             WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
            [workspaceId, bestOpen.id, id],
          );
          await logAction(client, workspaceId, id, "inserted", bestOpen.id, { observation: "update" });
          await logAction(client, workspaceId, bestOpen.id, "superseded", id, {
            previousTitle: bestOpen.title,
          });
          await client.query("COMMIT");
          return {
            signal,
            action: "superseded",
            relatedSignalId: bestOpen.id,
            match: {
              ftsRank: bestOpen.fts_rank,
              similarity: bestOpen.similarity,
              usedFullText: bestOpen.fts_match,
              usedVector: true,
            },
          };
        }

        const isRepost = laterDate && nearIdentical;
        const isDuplicate = !sameSource || isRepost || input.eventDate === bestOpen.event_date;
        if (isDuplicate || isRepost) {
          const id = randomUUID();
          const canonicalId = canonicalOf(bestOpen);
          const signal = await insertSignal(client, { ...input, workspaceId }, embedding, {
            id,
            status: "merged",
            clusterId: bestOpen.cluster_id,
            mergedInto: canonicalId,
            observation,
          });
          await logAction(client, workspaceId, id, isRepost ? "reposted" : "merged", canonicalId, {
            ftsRank: bestOpen.fts_rank,
            similarity: bestOpen.similarity,
            ftsMatch: bestOpen.fts_match,
            sourceUrl: input.sourceUrl,
          });
          await client.query("COMMIT");
          return {
            signal,
            action: isRepost ? "reposted" : "merged",
            relatedSignalId: canonicalId,
            match: {
              ftsRank: bestOpen.fts_rank,
              similarity: bestOpen.similarity,
              usedFullText: bestOpen.fts_match,
              usedVector: true,
            },
          };
        }
      }

      const id = randomUUID();
      const signal = await insertSignal(client, { ...input, workspaceId }, embedding, {
        id,
        status: "open",
        clusterId: id,
        observation,
      });
      await logAction(client, workspaceId, id, "inserted", null, { observation });
      await client.query("COMMIT");
      return { signal, action: "inserted", relatedSignalId: null };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

export async function retireSignal(
  workspaceId: string,
  signalId: string,
  reason: string,
): Promise<SignalRow> {
  const ws = requireWorkspace(workspaceId);
  await assertWorkspaceExists(ws);
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      const existing = await client.query<SignalRow>(
        `SELECT ${SIGNAL_COLUMNS} FROM signals WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [ws, signalId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new Error("signal not found in this workspace");
      }
      if (row.status === "retired") {
        await client.query("COMMIT");
        return mapSignal(row);
      }
      const updated = await client.query<SignalRow>(
        `UPDATE signals
         SET status = 'retired'
         WHERE workspace_id = $1 AND id = $2
         RETURNING ${SIGNAL_COLUMNS}`,
        [ws, signalId],
      );
      await logAction(client, ws, signalId, "retired", null, { reason, previousStatus: row.status });
      await client.query("COMMIT");
      return mapSignal(updated.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

function evidenceFrom(row: SignalRow, role: EvidenceItem["role"]): EvidenceItem {
  return {
    signalId: row.id,
    sourceUrl: row.source_url,
    sourceName: row.source_name,
    eventDate: toDateOnly(row.event_date),
    dateChecked: new Date(row.date_checked).toISOString(),
    status: row.status,
    title: row.title,
    role,
  };
}

async function loadCluster(workspaceId: string, clusterId: string): Promise<SignalRow[]> {
  const result = await query<SignalRow>(
    `SELECT ${SIGNAL_COLUMNS}
     FROM signals
     WHERE workspace_id = $1 AND cluster_id = $2
     ORDER BY event_date ASC, created_at ASC`,
    [workspaceId, clusterId],
  );
  return result.rows.map(mapSignal);
}

async function followHead(workspaceId: string, signal: SignalRow): Promise<SignalRow> {
  let current = signal;
  const seen = new Set<string>();
  while (current.status === "superseded" && current.superseded_by && !seen.has(current.id)) {
    seen.add(current.id);
    const next = await getSignal(workspaceId, current.superseded_by);
    if (!next) break;
    current = next;
  }
  if (current.status === "merged" && current.merged_into) {
    const canonical = await getSignal(workspaceId, current.merged_into);
    if (canonical) return followHead(workspaceId, canonical);
  }
  return current;
}

export async function recheckSignal(
  workspaceId: string,
  signalId: string,
  asOf?: string,
): Promise<RecheckResult> {
  const ws = requireWorkspace(workspaceId);
  await assertWorkspaceExists(ws);
  const original = await getSignal(ws, signalId);
  if (!original) {
    throw new Error("signal not found in this workspace");
  }

  const asOfIso = asOf ?? new Date().toISOString();
  const head = await followHead(ws, original);
  const cluster = await loadCluster(ws, head.cluster_id);
  const evidence: EvidenceItem[] = [];

  if (original.id !== head.id) {
    evidence.push(
      evidenceFrom(original, original.status === "superseded" ? "superseded" : "duplicate"),
    );
  }

  const closing = cluster.filter((row) => row.observation === "closed" || row.status === "closed");
  if (head.status === "closed" || closing.length > 0) {
    for (const row of cluster) {
      evidence.push(evidenceFrom(row, row.observation === "closed" ? "closing" : "canonical"));
    }
    return finishRecheck(ws, original.id, head.id, {
      verdict: "closed",
      reason: "A later stored observation closed this signal. The original row is unchanged.",
      signalId: original.id,
      clusterId: head.cluster_id,
      evidence,
    });
  }

  if (head.status === "retired" || original.status === "retired") {
    evidence.push(evidenceFrom(original, "canonical"));
    return finishRecheck(ws, original.id, head.id, {
      verdict: "closed",
      reason: "The signal was retired in this workspace.",
      signalId: original.id,
      clusterId: head.cluster_id,
      evidence,
    });
  }

  const canonical = cluster.find((row) => row.id === head.cluster_id) ?? head;
  evidence.push(evidenceFrom(canonical, "canonical"));

  const laterCopies = cluster.filter(
    (row) =>
      row.id !== canonical.id &&
      toDateOnly(row.event_date) > toDateOnly(canonical.event_date),
  );
  const otherSources = cluster.filter(
    (row) => row.id !== canonical.id && row.source_url !== canonical.source_url,
  );
  for (const row of otherSources) {
    evidence.push(evidenceFrom(row, "duplicate"));
  }
  for (const row of laterCopies) {
    if (!evidence.some((item) => item.signalId === row.id)) {
      evidence.push(evidenceFrom(row, "repost"));
    }
  }

  if (laterCopies.length > 0) {
    return finishRecheck(ws, original.id, head.id, {
      verdict: "repost",
      reason:
        "A later observation repeats the same event with a newer date. Two copies are still one source.",
      signalId: original.id,
      clusterId: head.cluster_id,
      evidence,
    });
  }

  const latestCheck = cluster.reduce((latest, row) =>
    Date.parse(row.date_checked) > Date.parse(latest.date_checked) ? row : latest,
  );
  const ageDays = daysBetween(asOfIso, latestCheck.date_checked);
  if (ageDays > STALE_AFTER_DAYS) {
    evidence.push(evidenceFrom(latestCheck, "stale_check"));
    return finishRecheck(ws, original.id, head.id, {
      verdict: "unknown",
      reason: `Last check is ${ageDays.toFixed(1)} days before the re-check date, past the demo window of ${STALE_AFTER_DAYS} days. The listing may have gone stale.`,
      signalId: original.id,
      clusterId: head.cluster_id,
      evidence,
    });
  }

  if (head.status !== "open") {
    return finishRecheck(ws, original.id, head.id, {
      verdict: "unknown",
      reason: `Current head status is ${head.status}, which is not enough to treat the situation as open.`,
      signalId: original.id,
      clusterId: head.cluster_id,
      evidence,
    });
  }

  return finishRecheck(ws, original.id, head.id, {
    verdict: "still_open",
    reason: "An open observation is stored, no closing evidence is present, and the last check is inside the demo window.",
    signalId: original.id,
    clusterId: head.cluster_id,
    evidence,
  });
}

async function finishRecheck(
  workspaceId: string,
  signalId: string,
  headId: string,
  result: RecheckResult,
): Promise<RecheckResult> {
  await query(
    `INSERT INTO signal_log (workspace_id, signal_id, action, related_signal_id, evidence)
     VALUES ($1, $2, 'rechecked', $3, $4::jsonb)`,
    [workspaceId, signalId, headId, JSON.stringify({ verdict: result.verdict, reason: result.reason })],
  );
  return result;
}

export async function outreachQueue(workspaceId: string, asOf?: string): Promise<
  Array<{ signal: SignalRow; recheck: RecheckResult }>
> {
  const ws = requireWorkspace(workspaceId);
  const open = await readMemory({ workspaceId: ws, status: "open", limit: 200 });
  const queued: Array<{ signal: SignalRow; recheck: RecheckResult }> = [];
  for (const signal of open) {
    const recheck = await recheckSignal(ws, signal.id, asOf);
    if (recheck.verdict === "still_open") {
      queued.push({ signal, recheck });
    }
  }
  return queued;
}

export async function listLog(workspaceId: string, signalId: string) {
  const ws = requireWorkspace(workspaceId);
  const result = await query(
    `SELECT id, signal_id, action, related_signal_id, evidence, created_at
     FROM signal_log
     WHERE workspace_id = $1 AND signal_id = $2
     ORDER BY id ASC`,
    [ws, signalId],
  );
  return result.rows;
}
