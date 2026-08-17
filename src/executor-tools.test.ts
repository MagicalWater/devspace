import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildExecutorMcpExecuteCode,
  createExecutorTransportFetch,
  mapExecutorMcpExecuteResult,
  executorScopedWrapperPath,
  parseExecutorDaemonManifest,
  parseExecutorCliOutput,
  parseExecutorToolPath,
} from "./executor-tools.js";

test("executor transport fetch extends HTTP timeouts beyond the MCP tool deadline", async () => {
  const calls: Array<{ input: unknown; init: Record<string, unknown> | undefined }> = [];
  let closed = false;
  const transport = createExecutorTransportFetch(600_000, {
    createDispatcher(options) {
      assert.equal(options.headersTimeout, 605_000);
      assert.equal(options.bodyTimeout, 605_000);
      return {
        async close() {
          closed = true;
        },
      };
    },
    async fetch(input, init) {
      calls.push({ input, init: init as Record<string, unknown> | undefined });
      return new Response("ok");
    },
  });

  await transport.fetch("http://127.0.0.1:4788/mcp", { method: "POST" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.init?.dispatcher);
  await transport.close();
  assert.equal(closed, true);
});

test("executor adapter is enabled only for the governed production scope", () => {
  assert.equal(executorScopedWrapperPath({}), undefined);
  const scope = path.resolve("bridge-scope");
  assert.equal(
    executorScopedWrapperPath({ EXECUTOR_SCOPE_DIR: scope }),
    path.join(scope, "scripts", "invoke-executor-scoped.ps1"),
  );
  assert.equal(
    executorScopedWrapperPath({
      EXECUTOR_SCOPE_DIR: scope,
      EXECUTOR_DATA_DIR: path.resolve("isolated-executor"),
    }),
    undefined,
  );
});

test("executor adapter accepts downstream paths and blocks administrative paths", () => {
  assert.deepEqual(
    parseExecutorToolPath("pencil.user.desktop.browser"),
    ["pencil", "user", "desktop", "browser"],
  );
  assert.throws(
    () => parseExecutorToolPath("executor.coreTools.connections.remove"),
    /administrative tools are not allowed/,
  );
  assert.throws(
    () => parseExecutorToolPath("pencil.browser"),
    /full downstream path/,
  );
  assert.throws(
    () => parseExecutorToolPath("pencil.user.desktop.browser;echo"),
    /unsupported characters/,
  );
});

test("executor adapter preserves MCP image content instead of serializing it as text", () => {
  const result = parseExecutorCliOutput(JSON.stringify({
    ok: true,
    data: {
      content: [
        { type: "text", text: "generated" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    },
  }));

  assert.deepEqual(result, {
    content: [
      { type: "text", text: "generated" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
  });
});

test("executor adapter fails closed on unsupported MCP content types", () => {
  assert.throws(
    () => parseExecutorCliOutput(JSON.stringify({
      ok: true,
      data: { content: [{ type: "audio", data: "AA==", mimeType: "audio/wav" }] },
    })),
    /Unsupported Executor MCP content type: audio/,
  );
});

test("executor adapter keeps approval handoff text readable", () => {
  const result = parseExecutorCliOutput("Execution paused: approve in browser: http://localhost:4788/resume/test");
  assert.deepEqual(result, {
    content: [{
      type: "text",
      text: "Execution paused: approve in browser: http://localhost:4788/resume/test",
    }],
  });
});

test("executor MCP manifest accepts only the governed loopback daemon for this scope", () => {
  const scope = path.resolve("bridge-scope");
  const parsed = parseExecutorDaemonManifest({
    scopeDir: scope,
    connection: {
      apiBaseUrl: "http://127.0.0.1:4788",
      auth: { kind: "bearer", token: "secret-token" },
    },
  }, scope);

  assert.equal(parsed.url.href, "http://127.0.0.1:4788/mcp");
  assert.equal(parsed.token, "secret-token");
  assert.throws(
    () => parseExecutorDaemonManifest({
      scopeDir: scope,
      connection: {
        apiBaseUrl: "https://executor.example.com",
        auth: { kind: "bearer", token: "secret-token" },
      },
    }, scope),
    /loopback/,
  );
  assert.throws(
    () => parseExecutorDaemonManifest({
      scopeDir: path.resolve("other-scope"),
      connection: {
        apiBaseUrl: "http://127.0.0.1:4788",
        auth: { kind: "bearer", token: "secret-token" },
      },
    }, scope),
    /scope/,
  );
});

test("executor MCP execute code emits native content and serializes ordinary data as text", () => {
  const code = buildExecutorMcpExecuteCode(
    "chatgpt-web-generation.org.default.generate_chatgpt_web_generation",
    { prompt: "apple" },
  );
  assert.match(code, /tools\["chatgpt-web-generation\.org\.default\.generate_chatgpt_web_generation"\]/);
  assert.match(code, /for \(const item of content\) emit\(item\)/);
  assert.match(code, /JSON\.stringify\(result\.data, null, 2\)/);
  assert.match(code, /__DEVSPACE_EXECUTOR_TOOL_ERROR__:/);
});

test("executor MCP adapter preserves downstream tool errors as MCP tool errors", () => {
  const result = mapExecutorMcpExecuteResult([
    {
      type: "text",
      text: `__DEVSPACE_EXECUTOR_TOOL_ERROR__:${JSON.stringify({
          code: "mcp_tool_error",
          message: "invalid input",
      })}`,
    },
  ]);

  assert.deepEqual(result, {
    isError: true,
    content: [{ type: "text", text: "mcp_tool_error: invalid input" }],
  });
});

test("executor MCP adapter does not reinterpret successful JSON text as an error", () => {
  const text = JSON.stringify({
    ok: false,
    error: { code: "business_state", message: "ordinary payload" },
  });
  assert.deepEqual(mapExecutorMcpExecuteResult([{ type: "text", text }]), {
    content: [{ type: "text", text }],
  });
});
