import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  executorScopedWrapperPath,
  parseExecutorCliOutput,
  parseExecutorToolPath,
} from "./executor-tools.js";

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
