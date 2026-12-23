import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { pool } from "./db.js";
import {
  addSignal,
  ensureWorkspace,
  readMemory,
  recheckSignal,
  retireSignal,
} from "./memory.js";

function textResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "signal-memory",
    version: "1.0.0",
  });

  server.tool(
    "read_memory",
    "Read stored signals for one workspace. workspace_id is required. Data never crosses workspaces.",
    {
      workspace_id: z.string().min(1).describe("Workspace to read. Required."),
      subject_name: z.string().optional().describe("Optional company or person name filter."),
      status: z
        .enum(["open", "superseded", "closed", "merged", "retired"])
        .optional()
        .describe("Optional status filter."),
      query: z.string().optional().describe("Optional full-text query."),
      limit: z.number().int().min(1).max(200).optional(),
      recheck_signal_id: z
        .string()
        .uuid()
        .optional()
        .describe("If set, also re-check this signal and return the verdict with evidence."),
    },
    async (args) => {
      try {
        const signals = await readMemory({
          workspaceId: args.workspace_id,
          subjectName: args.subject_name,
          status: args.status,
          queryText: args.query,
          limit: args.limit,
        });
        const recheck = args.recheck_signal_id
          ? await recheckSignal(args.workspace_id, args.recheck_signal_id)
          : undefined;
        return textResult({ workspaceId: args.workspace_id, signals, recheck });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "add_signal",
    "Store a buying signal in one workspace. Duplicates are merged, updates supersede, and closing observations close the old row without rewriting it.",
    {
      workspace_id: z.string().min(1),
      source_url: z.string().url(),
      source_name: z.string().min(1),
      event_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      date_checked: z.string().min(1),
      subject_kind: z.enum(["company", "person"]),
      subject_name: z.string().min(1),
      kind: z.string().min(1).describe("For example hiring, funding, or leadership."),
      title: z.string().min(1),
      body: z.string().min(1),
      observation: z.enum(["open", "closed", "update"]).optional(),
    },
    async (args) => {
      try {
        await ensureWorkspace(args.workspace_id);
        const result = await addSignal({
          workspaceId: args.workspace_id,
          sourceUrl: args.source_url,
          sourceName: args.source_name,
          eventDate: args.event_date,
          dateChecked: args.date_checked,
          subjectKind: args.subject_kind,
          subjectName: args.subject_name,
          kind: args.kind,
          title: args.title,
          body: args.body,
          observation: args.observation,
        });
        return textResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "retire_signal",
    "Retire a signal in one workspace. The row stays in history with status retired.",
    {
      workspace_id: z.string().min(1),
      signal_id: z.string().uuid(),
      reason: z.string().min(1),
    },
    async (args) => {
      try {
        const signal = await retireSignal(args.workspace_id, args.signal_id, args.reason);
        return textResult({ signal });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun = process.argv[1]?.includes("mcp.ts") || process.argv[1]?.includes("mcp.js");
if (isDirectRun) {
  main().catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
}
