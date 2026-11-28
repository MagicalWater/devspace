import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildExecutorMcpExecuteCode,
  createCancellationAwareExecutorTransport,
  createExecutorTransportFetch,
  mapExecutorMcpExecuteResult,
  executorScopedWrapperPath,
  parseExecutorInternalError,
  parseExecutorDaemonManifest,
  parseExecutorCliOutput,
  parseExecutorToolPath,
  projectExecutorImageContent,
} from "./executor-tools.js";

test("optional structured image projection preserves all native images or explicitly omits the whole oversized batch", () => {
  const first = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  const second = { type: "image" as const, data: "d29ybGQ=", mimeType: "image/jpeg" };
  const content = [{ type: "text" as const, text: "done" }, first, second];
  assert.deepEqual(projectExecutorImageContent(content, {}), { imageCount: 2 });
  assert.deepEqual(projectExecutorImageContent(content, { includeImageContent: true }), {
    imageCount: 2, imageContent: [first, second],
  });
  assert.deepEqual(projectExecutorImageContent([], { includeImageContent: true }), {
    imageCount: 0, imageContent: [],
  });
  const large = { ...first, data: "A".repeat(4 * 1024 * 1024) };
  assert.deepEqual(projectExecutorImageContent([large], { includeImageContent: true }), {
    imageCount: 1, imageContent: [large],
  });
  assert.deepEqual(projectExecutorImageContent(content, { includeImageContent: false }), {
    imageCount: 2,
  });
  const oversized = [large, second];
  assert.deepEqual(projectExecutorImageContent(oversized, { includeImageContent: true }), {
    imageCount: 2, imageContentOmissionReason: "size_limit",
  });
  assert.equal(oversized[0], large);
});

test("executor cancellation-aware transport waits for the SDK cancellation send before close", async () => {
  let releaseCancellation!: () => void;
  let closed = false;
  const cancellation = new Promise<void>((resolve) => {
    releaseCancellation = resolve;
  });
  const underlying = {
    onclose: undefined,
    onerror: undefined,
    onmessage: undefined,
    async start() {},
    async send(message: unknown) {
      if (
        typeof message === "object"
        && message !== null
        && "method" in message
        && message.method === "notifications/cancelled"
      ) {
        await cancellation;
      }
    },
    async close() {
      closed = true;
    },
  };
  const transport = createCancellationAwareExecutorTransport(underlying);

  const send = transport.send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 1, reason: "timeout" },
  });
  let drainSettled = false;
  const drain = transport.waitForPendingCancellationSends(500).then((result) => {
    drainSettled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drainSettled, false);
  assert.equal(closed, false);

  releaseCancellation();
  await send;
  assert.equal(await drain, true);
  await transport.close();
  assert.equal(closed, true);
});

test("executor cancellation-aware transport bounds cancellation drain failure", async () => {
  const underlying = {
    onclose: undefined,
    onerror: undefined,
    onmessage: undefined,
    async start() {},
    async send(message: unknown) {
      if (
        typeof message === "object"
        && message !== null
        && "method" in message
        && message.method === "notifications/cancelled"
      ) {
        await new Promise(() => undefined);
      }
    },
    async close() {},
  };
  const transport = createCancellationAwareExecutorTransport(underlying);
  void transport.send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 1, reason: "timeout" },
  });

  const startedAt = Date.now();
  assert.equal(await transport.waitForPendingCancellationSends(20), false);
  assert.ok(Date.now() - startedAt < 500);
});

test("executor opaque internal errors are attributed only by exact correlation shape", () => {
  assert.deepEqual(parseExecutorInternalError("Internal tool error [e788498d]"), {
    boundary: "executor",
    correlationId: "e788498d",
  });
  assert.equal(parseExecutorInternalError("prefix Internal tool error [e788498d]"), undefined);
  assert.equal(parseExecutorInternalError("Internal tool error [E788498D]"), undefined);
  assert.equal(parseExecutorInternalError("Internal tool error [e788498]"), undefined);
});

test("executor MCP result preserves opaque text while attaching Executor attribution", () => {
  assert.deepEqual(mapExecutorMcpExecuteResult([
    { type: "text", text: "Internal tool error [e788498d]" },
  ]), {
    content: [{ type: "text", text: "Internal tool error [e788498d]" }],
    executorInternalError: {
      boundary: "executor",
      correlationId: "e788498d",
    },
  });

  assert.deepEqual(mapExecutorMcpExecuteResult([
    { type: "text", text: "Error: Internal tool error [8f2d1be4]" },
  ]), {
    content: [{ type: "text", text: "Error: Internal tool error [8f2d1be4]" }],
    executorInternalError: {
      boundary: "executor",
      correlationId: "8f2d1be4",
    },
  });
});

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
    path.join(scope, "scripts", "executor", "invoke-executor-scoped.ps1"),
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
