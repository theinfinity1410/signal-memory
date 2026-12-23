import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { pool, query } from "../src/db.js";
import {
  addSignal,
  ensureWorkspace,
  getSignal,
  listLog,
  outreachQueue,
  readMemory,
  recheckSignal,
  resetWorkspace,
  retireSignal,
} from "../src/memory.js";

const WS = "test-main";
const OTHER = "test-other";

async function fresh(): Promise<void> {
  await resetWorkspace(WS);
  await resetWorkspace(OTHER);
  await ensureWorkspace(WS, "Test");
  await ensureWorkspace(OTHER, "Other");
}

before(async () => {
  await query("SELECT 1");
  await fresh();
});

after(async () => {
  await resetWorkspace(WS);
  await resetWorkspace(OTHER);
  await pool.end();
});

describe("supersede and close keep history", () => {
  test("an update supersedes the old row without rewriting its text", async () => {
    await fresh();
    const original = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://redwood.example/careers/revops",
      sourceName: "Redwood careers",
      eventDate: "2026-12-01",
      dateChecked: "2026-12-15T10:00:00Z",
      subjectKind: "company",
      subjectName: "Redwood Billing",
      kind: "hiring",
      title: "Revenue Operations Manager",
      body: "Clean CRM stages and publish a weekly forecast.",
      observation: "open",
    });
    const update = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://redwood.example/careers/revops",
      sourceName: "Redwood careers",
      eventDate: "2026-12-14",
      dateChecked: "2026-12-20T10:00:00Z",
      subjectKind: "company",
      subjectName: "Redwood Billing",
      kind: "hiring",
      title: "Revenue Operations Manager",
      body: "Own the CRM migration, rebuild lifecycle reporting, and sit with sales leadership on forecast calls.",
      observation: "update",
    });

    const oldRow = await getSignal(WS, original.signal.id);
    const newRow = await getSignal(WS, update.signal.id);
    assert.equal(update.action, "superseded");
    assert.equal(oldRow?.status, "superseded");
    assert.equal(oldRow?.superseded_by, update.signal.id);
    assert.equal(oldRow?.body, "Clean CRM stages and publish a weekly forecast.");
    assert.equal(newRow?.status, "open");
    assert.equal(newRow?.body.includes("CRM migration"), true);

    const log = await listLog(WS, original.signal.id);
    assert.equal(log.some((entry) => entry.action === "inserted"), true);
    assert.equal(log.some((entry) => entry.action === "superseded"), true);
  });

  test("a closing observation marks the old signal closed and keeps both rows", async () => {
    await fresh();
    const open = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://boards.example/lumen/onboarding",
      sourceName: "Example Job Board",
      eventDate: "2026-11-20",
      dateChecked: "2026-12-18T11:00:00Z",
      subjectKind: "company",
      subjectName: "Lumen Works",
      kind: "hiring",
      title: "Onboarding Specialist",
      body: "Document the current onboarding flow and train the support team.",
      observation: "open",
    });
    const closed = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://lumen.example/careers/onboarding",
      sourceName: "Lumen Works careers",
      eventDate: "2026-12-18",
      dateChecked: "2026-12-21T08:00:00Z",
      subjectKind: "company",
      subjectName: "Lumen Works",
      kind: "hiring",
      title: "Onboarding Specialist",
      body: "This role is closed. The position has been filled.",
      observation: "closed",
    });

    const oldRow = await getSignal(WS, open.signal.id);
    const closeRow = await getSignal(WS, closed.signal.id);
    assert.equal(closed.action, "closed");
    assert.equal(oldRow?.status, "closed");
    assert.equal(oldRow?.closed_by, closed.signal.id);
    assert.equal(oldRow?.body, "Document the current onboarding flow and train the support team.");
    assert.equal(closeRow?.observation, "closed");

    const recheck = await recheckSignal(WS, open.signal.id, "2026-12-22T00:00:00Z");
    assert.equal(recheck.verdict, "closed");
    assert.equal(recheck.evidence.length > 0, true);
    assert.equal(
      recheck.evidence.some((item) => item.sourceUrl === "https://lumen.example/careers/onboarding"),
      true,
    );
  });
});

describe("duplicate merge", () => {
  test("the same event from two sources is merged and uses stored search fields", async () => {
    await fresh();
    const first = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://boards.example/brightline/payroll-eng",
      sourceName: "Example Job Board",
      eventDate: "2026-12-08",
      dateChecked: "2026-12-20T14:00:00Z",
      subjectKind: "company",
      subjectName: "Brightline Payroll",
      kind: "hiring",
      title: "Payroll Integrations Engineer",
      body: "Build payroll provider integrations and replace the nightly CSV import.",
      observation: "open",
    });
    const second = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://www.linkedin.example/jobs/brightline-payroll-eng",
      sourceName: "Example Professional Network",
      eventDate: "2026-12-08",
      dateChecked: "2026-12-20T14:10:00Z",
      subjectKind: "company",
      subjectName: "Brightline Payroll",
      kind: "hiring",
      title: "Payroll Integrations Engineer",
      body: "Build payroll provider integrations and replace the nightly CSV import.",
      observation: "open",
    });

    assert.equal(second.action, "merged");
    assert.equal(second.relatedSignalId, first.signal.id);
    assert.equal(second.signal.status, "merged");
    assert.equal(second.signal.merged_into, first.signal.id);
    assert.equal(second.match?.usedVector, true);
    assert.equal((second.match?.similarity ?? 0) > 0.7, true);

    const stored = await query<{ fts: boolean; dims: number }>(
      `SELECT search_document @@ plainto_tsquery('english', 'payroll integrations') AS fts,
              vector_dims(embedding) AS dims
       FROM signals WHERE workspace_id = $1 AND id = $2`,
      [WS, second.signal.id],
    );
    assert.equal(stored.rows[0]?.fts, true);
    assert.equal(stored.rows[0]?.dims, 384);

    const queue = await outreachQueue(WS, "2026-12-22T00:00:00Z");
    assert.equal(queue.length, 1);
    assert.equal(queue[0]?.signal.id, first.signal.id);
  });

  test("different roles at the same company are not merged", async () => {
    await fresh();
    await addSignal({
      workspaceId: WS,
      sourceUrl: "https://sable.example/careers/backend",
      sourceName: "Sable Cloud careers",
      eventDate: "2026-12-11",
      dateChecked: "2026-12-20T10:00:00Z",
      subjectKind: "company",
      subjectName: "Sable Cloud",
      kind: "hiring",
      title: "Backend Engineer",
      body: "Own the billing service, write migrations, and keep the payments API reliable.",
      observation: "open",
    });
    const designer = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://sable.example/careers/designer",
      sourceName: "Sable Cloud careers",
      eventDate: "2026-12-11",
      dateChecked: "2026-12-20T10:05:00Z",
      subjectKind: "company",
      subjectName: "Sable Cloud",
      kind: "hiring",
      title: "Product Designer",
      body: "Design the admin console for workspace billing and invoice history.",
      observation: "open",
    });
    assert.equal(designer.action, "inserted");
    const queue = await outreachQueue(WS, "2026-12-22T00:00:00Z");
    assert.equal(queue.length, 2);
  });
});

describe("re-check verdicts", () => {
  test("still open, closed, repost, and unknown", async () => {
    await fresh();
    const open = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://cedar.example/careers/cs-first",
      sourceName: "Cedar Systems careers",
      eventDate: "2026-12-14",
      dateChecked: "2026-12-20T10:00:00Z",
      subjectKind: "company",
      subjectName: "Cedar Systems",
      kind: "hiring",
      title: "Customer Success Manager",
      body: "First customer-success hire. Standardize handovers and write the onboarding path for new accounts.",
      observation: "open",
    });
    const openCheck = await recheckSignal(WS, open.signal.id, "2026-12-22T00:00:00Z");
    assert.equal(openCheck.verdict, "still_open");
    assert.equal(openCheck.evidence[0]?.sourceUrl, "https://cedar.example/careers/cs-first");

    const stale = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://aggregator.example/harbor/cs-lead",
      sourceName: "Copied aggregator listing",
      eventDate: "2026-09-12",
      dateChecked: "2026-11-20T12:00:00Z",
      subjectKind: "company",
      subjectName: "Harbor Apps",
      kind: "hiring",
      title: "Customer Success Lead",
      body: "Maintain the existing onboarding library and weekly account reviews.",
      observation: "open",
    });
    const staleCheck = await recheckSignal(WS, stale.signal.id, "2026-12-22T00:00:00Z");
    assert.equal(staleCheck.verdict, "unknown");

    const first = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://boards.example/northwind/mops",
      sourceName: "Example Job Board",
      eventDate: "2026-11-02",
      dateChecked: "2026-12-19T09:00:00Z",
      subjectKind: "company",
      subjectName: "Northwind Analytics",
      kind: "hiring",
      title: "Marketing Operations Manager",
      body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales.",
      observation: "open",
    });
    await addSignal({
      workspaceId: WS,
      sourceUrl: "https://boards.example/northwind/mops",
      sourceName: "Example Job Board",
      eventDate: "2026-12-10",
      dateChecked: "2026-12-20T09:00:00Z",
      subjectKind: "company",
      subjectName: "Northwind Analytics",
      kind: "hiring",
      title: "Marketing Operations Manager",
      body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales.",
      observation: "open",
    });
    const repostCheck = await recheckSignal(WS, first.signal.id, "2026-12-22T00:00:00Z");
    assert.equal(repostCheck.verdict, "repost");
    assert.equal(repostCheck.evidence.some((item) => item.role === "repost"), true);

    const queue = await outreachQueue(WS, "2026-12-22T00:00:00Z");
    const queuedIds = queue.map((item) => item.signal.id);
    assert.equal(queuedIds.includes(open.signal.id), true);
    assert.equal(queuedIds.includes(stale.signal.id), false);
    assert.equal(queuedIds.includes(first.signal.id), false);
  });
});

describe("workspace scoping", () => {
  test("reads, merges, and re-checks stay inside one workspace", async () => {
    await fresh();
    const main = await addSignal({
      workspaceId: WS,
      sourceUrl: "https://cedar.example/careers/cs-first",
      sourceName: "Cedar Systems careers",
      eventDate: "2026-12-14",
      dateChecked: "2026-12-20T10:00:00Z",
      subjectKind: "company",
      subjectName: "Cedar Systems",
      kind: "hiring",
      title: "Customer Success Manager",
      body: "First customer-success hire. Standardize handovers and write the onboarding path for new accounts.",
      observation: "open",
    });
    const other = await addSignal({
      workspaceId: OTHER,
      sourceUrl: "https://cedar.example/careers/cs-first",
      sourceName: "Cedar Systems careers",
      eventDate: "2026-12-14",
      dateChecked: "2026-12-20T10:00:00Z",
      subjectKind: "company",
      subjectName: "Cedar Systems",
      kind: "hiring",
      title: "Customer Success Manager",
      body: "First customer-success hire. Standardize handovers and write the onboarding path for new accounts.",
      observation: "open",
    });

    assert.equal(other.action, "inserted");
    assert.equal(await getSignal(OTHER, main.signal.id), null);
    assert.equal(await getSignal(WS, other.signal.id), null);

    const otherRead = await readMemory({ workspaceId: OTHER });
    assert.equal(otherRead.length, 1);
    assert.equal(otherRead[0]?.id, other.signal.id);

    await assert.rejects(() => recheckSignal(OTHER, main.signal.id), /not found/);
    await assert.rejects(() => retireSignal(OTHER, main.signal.id, "wrong workspace"), /not found/);
    await assert.rejects(() => readMemory({ workspaceId: "" }), /workspace_id is required/);

    const retired = await retireSignal(WS, main.signal.id, "seller marked do-not-contact");
    assert.equal(retired.status, "retired");
    const stillThere = await getSignal(WS, main.signal.id);
    assert.equal(stillThere?.title, "Customer Success Manager");
    const otherStillOpen = await getSignal(OTHER, other.signal.id);
    assert.equal(otherStillOpen?.status, "open");
  });
});
