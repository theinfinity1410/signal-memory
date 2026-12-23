import { pool } from "./db.js";
import { addSignal, ensureWorkspace, recheckSignal, resetWorkspace } from "./memory.js";

const WORKSPACE = "demo";

async function seed(): Promise<void> {
  await resetWorkspace(WORKSPACE);
  await resetWorkspace("other");
  await ensureWorkspace(WORKSPACE, "Demo workspace");
  await ensureWorkspace("other", "Isolation check workspace");

  const first = await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://boards.example/northwind/mops-1",
    sourceName: "Example Job Board",
    eventDate: "2026-11-02",
    dateChecked: "2026-12-20T09:00:00Z",
    subjectKind: "company",
    subjectName: "Northwind Analytics",
    kind: "hiring",
    title: "Marketing Operations Manager",
    body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales. First dedicated marketing operations hire.",
    observation: "open",
  });

  await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://www.linkedin.example/jobs/northwind-mops",
    sourceName: "Example Professional Network",
    eventDate: "2026-11-02",
    dateChecked: "2026-12-20T09:05:00Z",
    subjectKind: "company",
    subjectName: "Northwind Analytics",
    kind: "hiring",
    title: "Marketing Operations Manager",
    body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales. First dedicated marketing operations hire.",
    observation: "open",
  });

  await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://boards.example/northwind/mops-1",
    sourceName: "Example Job Board",
    eventDate: "2026-12-10",
    dateChecked: "2026-12-20T09:10:00Z",
    subjectKind: "company",
    subjectName: "Northwind Analytics",
    kind: "hiring",
    title: "Marketing Operations Manager",
    body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales. First dedicated marketing operations hire.",
    observation: "open",
  });

  const harbor = await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://harbor.example/careers/cs-lead",
    sourceName: "Harbor Apps careers",
    eventDate: "2026-10-01",
    dateChecked: "2026-12-01T12:00:00Z",
    subjectKind: "company",
    subjectName: "Harbor Apps",
    kind: "hiring",
    title: "Customer Success Lead",
    body: "Maintain the existing onboarding library and weekly account reviews.",
    observation: "open",
  });

  await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://lumen.example/careers/onboarding",
    sourceName: "Lumen Works careers",
    eventDate: "2026-12-12",
    dateChecked: "2026-12-21T08:00:00Z",
    subjectKind: "company",
    subjectName: "Lumen Works",
    kind: "hiring",
    title: "Onboarding Specialist",
    body: "Bring onboarding documentation in-house and replace the outside vendor.",
    observation: "open",
  });

  await addSignal({
    workspaceId: WORKSPACE,
    sourceUrl: "https://lumen.example/careers/onboarding",
    sourceName: "Lumen Works careers",
    eventDate: "2026-12-18",
    dateChecked: "2026-12-21T08:30:00Z",
    subjectKind: "company",
    subjectName: "Lumen Works",
    kind: "hiring",
    title: "Onboarding Specialist",
    body: "This role is closed. The position has been filled.",
    observation: "closed",
  });

  await addSignal({
    workspaceId: "other",
    sourceUrl: "https://boards.example/northwind/mops-1",
    sourceName: "Example Job Board",
    eventDate: "2026-11-02",
    dateChecked: "2026-12-20T09:00:00Z",
    subjectKind: "company",
    subjectName: "Northwind Analytics",
    kind: "hiring",
    title: "Marketing Operations Manager",
    body: "Own the CRM migration, lifecycle reporting, and handoff from marketing to sales.",
    observation: "open",
  });

  const northwind = await recheckSignal(WORKSPACE, first.signal.id, "2026-12-22T00:00:00Z");
  const harborCheck = await recheckSignal(WORKSPACE, harbor.signal.id, "2026-12-22T00:00:00Z");

  console.log(
    JSON.stringify(
      {
        workspace: WORKSPACE,
        seeded: true,
        sampleRechecks: { northwind, harbor: harborCheck },
      },
      null,
      2,
    ),
  );
}

seed()
  .then(async () => {
    await pool.end();
  })
  .catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
