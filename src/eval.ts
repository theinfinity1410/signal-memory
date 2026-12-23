import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";
import { embed } from "./embed.js";
import {
  addSignal,
  ensureWorkspace,
  outreachQueue,
  readMemory,
  recheckSignal,
  resetWorkspace,
} from "./memory.js";
import type { Observation, RecheckVerdict, SubjectKind } from "./types.js";

type EvalSignal = {
  sourceUrl: string;
  sourceName: string;
  eventDate: string;
  dateChecked: string;
  title: string;
  body: string;
  observation: Observation;
};

type EvalCase = {
  id: string;
  category: string;
  subjectName: string;
  subjectKind?: SubjectKind;
  otherWorkspace?: boolean;
  signals: EvalSignal[];
  expectedVerdict: RecheckVerdict;
  expectedOutreach: boolean;
  expectedOpenCount?: number;
  mergePairs: Array<[number, number]>;
  expectSupersede?: boolean;
};

type EvalFile = {
  label: string;
  note: string;
  asOf: string;
  cases: EvalCase[];
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const casesPath = path.join(root, "eval", "cases.json");

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index]!;
}

function ms(values: number[]): { n: number; mean: number; p50: number; p95: number } {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    n: values.length,
    mean: Number(mean.toFixed(2)),
    p50: Number(percentile(values, 50).toFixed(2)),
    p95: Number(percentile(values, 95).toFixed(2)),
  };
}

async function run(): Promise<void> {
  const fixture = JSON.parse(fs.readFileSync(casesPath, "utf8")) as EvalFile;
  if (fixture.label !== "SYNTHETIC") {
    throw new Error("eval set must be labeled SYNTHETIC");
  }

  const warmupStarted = performance.now();
  await embed("warmup");
  const warmupMs = Number((performance.now() - warmupStarted).toFixed(2));

  const addLatencies: number[] = [];
  const recheckLatencies: number[] = [];
  let mergeExpected = 0;
  let mergeHit = 0;
  let recheckHit = 0;
  let naiveQueued = 0;
  let naiveBadQueued = 0;
  let memoryQueued = 0;
  let memoryBadQueued = 0;
  let badSignals = 0;
  const caseRows: Array<Record<string, unknown>> = [];

  for (const evalCase of fixture.cases) {
    const workspaceId = `eval-${evalCase.id}`;
    await resetWorkspace(workspaceId);
    await ensureWorkspace(workspaceId, evalCase.id);

    if (evalCase.otherWorkspace) {
      await resetWorkspace(`${workspaceId}-other`);
      await ensureWorkspace(`${workspaceId}-other`, "other");
      await addSignal({
        workspaceId: `${workspaceId}-other`,
        sourceUrl: evalCase.signals[0]!.sourceUrl,
        sourceName: evalCase.signals[0]!.sourceName,
        eventDate: evalCase.signals[0]!.eventDate,
        dateChecked: evalCase.signals[0]!.dateChecked,
        subjectKind: evalCase.subjectKind ?? "company",
        subjectName: evalCase.subjectName,
        kind: "hiring",
        title: evalCase.signals[0]!.title,
        body: evalCase.signals[0]!.body,
        observation: "open",
      });
    }

    const storedIds: string[] = [];
    const actions: string[] = [];

    for (const signal of evalCase.signals) {
      const started = performance.now();
      const result = await addSignal({
        workspaceId,
        sourceUrl: signal.sourceUrl,
        sourceName: signal.sourceName,
        eventDate: signal.eventDate,
        dateChecked: signal.dateChecked,
        subjectKind: evalCase.subjectKind ?? "company",
        subjectName: evalCase.subjectName,
        kind: "hiring",
        title: signal.title,
        body: signal.body,
        observation: signal.observation,
      });
      addLatencies.push(performance.now() - started);
      storedIds.push(result.signal.id);
      actions.push(result.action);
      naiveQueued += 1;
    }

    for (const [, right] of evalCase.mergePairs) {
      mergeExpected += 1;
      const later = await readMemory({ workspaceId, limit: 50 });
      const laterRow = later.find((row) => row.id === storedIds[right]);
      if (laterRow?.status === "merged") {
        mergeHit += 1;
      }
    }

    if (evalCase.expectSupersede) {
      const first = (await readMemory({ workspaceId, limit: 50 })).find((row) => row.id === storedIds[0]);
      if (!first || first.status !== "superseded") {
        actions.push("supersede-miss");
      }
    }

    const recheckStarted = performance.now();
    const recheck = await recheckSignal(workspaceId, storedIds[0]!, fixture.asOf);
    recheckLatencies.push(performance.now() - recheckStarted);
    if (recheck.verdict === evalCase.expectedVerdict) recheckHit += 1;

    const queue = await outreachQueue(workspaceId, fixture.asOf);
    memoryQueued += queue.length;

    const leakedOther = evalCase.otherWorkspace
      ? (await readMemory({ workspaceId, limit: 50 })).some((row) => row.workspace_id !== workspaceId)
      : false;

    const caseShouldQueue = evalCase.expectedOutreach;
    const expectedQueueSize = evalCase.expectedOpenCount ?? (caseShouldQueue ? 1 : 0);
    if (!caseShouldQueue) {
      badSignals += evalCase.signals.length;
      naiveBadQueued += evalCase.signals.length;
      memoryBadQueued += queue.length;
    } else if (evalCase.category === "duplicate") {
      // The second board copy is a repeat and should not become a second queue item.
      badSignals += 1;
      naiveBadQueued += 1;
      memoryBadQueued += Math.max(0, queue.length - 1);
    } else if (evalCase.category === "update") {
      badSignals += 1;
      naiveBadQueued += 1;
      memoryBadQueued += queue.some((item) => item.signal.id === storedIds[0]) ? 1 : 0;
    }

    caseRows.push({
      id: evalCase.id,
      category: evalCase.category,
      actions,
      expectedVerdict: evalCase.expectedVerdict,
      actualVerdict: recheck.verdict,
      expectedQueueSize,
      memoryQueueSize: queue.length,
      naiveQueueSize: evalCase.signals.length,
      leakedOtherWorkspace: leakedOther,
      evidenceCount: recheck.evidence.length,
    });
  }

  const report = {
    label: fixture.label,
    note: fixture.note,
    asOf: fixture.asOf,
    cases: fixture.cases.length,
    signalsIngested: naiveQueued,
    mergeRecall: {
      hit: mergeHit,
      expected: mergeExpected,
      recall: mergeExpected === 0 ? null : Number((mergeHit / mergeExpected).toFixed(3)),
    },
    recheckRecall: {
      hit: recheckHit,
      expected: fixture.cases.length,
      recall: Number((recheckHit / fixture.cases.length).toFixed(3)),
    },
    outreachLeak: {
      badSignals,
      naiveBadQueued,
      memoryBadQueued,
      naiveLeakRate: badSignals === 0 ? null : Number((naiveBadQueued / badSignals).toFixed(3)),
      memoryLeakRate: badSignals === 0 ? null : Number((memoryBadQueued / badSignals).toFixed(3)),
      naiveQueued,
      memoryQueued,
    },
    latencyMs: {
      embeddingWarmup: warmupMs,
      addSignal: ms(addLatencies),
      recheckSignal: ms(recheckLatencies),
    },
    casesDetail: caseRows,
  };

  const outPath = path.join(root, "eval", "last-run.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

run()
  .then(async () => {
    await pool.end();
  })
  .catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
