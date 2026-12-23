import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, describe, test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function rpc(id: number, method: string, params?: unknown) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
}

describe("MCP stdio server", () => {
  test("lists tools and requires workspace_id", async () => {
    const child = spawn("npx", ["tsx", "src/mcp.ts"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const responses: unknown[] = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    const waitFor = async (id: number) => {
      const start = Date.now();
      while (Date.now() - start < 20000) {
        const found = responses.find((item) => (item as { id?: number }).id === id);
        if (found) return found as { result?: { tools?: Array<{ name: string }> }; error?: unknown };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for MCP response ${id}`);
    };

    child.stdin.write(
      rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      }),
    );
    await waitFor(1);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(rpc(2, "tools/list"));
    const listed = await waitFor(2);
    const names = (listed.result?.tools ?? []).map((tool) => tool.name).sort();
    assert.deepEqual(names, ["add_signal", "read_memory", "retire_signal"]);

    child.stdin.write(
      rpc(3, "tools/call", {
        name: "read_memory",
        arguments: {},
      }),
    );
    const missing = await waitFor(3);
    const missingText = JSON.stringify(missing);
    assert.equal(missingText.includes("workspace_id") || missingText.toLowerCase().includes("required"), true);

    child.kill();
  });
});

after(() => {
  // The spawned server is killed in the test. Nothing else to clean up.
});
