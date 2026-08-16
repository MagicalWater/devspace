import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Agent, fetch as undiciFetch } from "undici";

const DEFAULT_EXECUTOR_TIMEOUT_MS = 10 * 60 * 1_000;
const EXECUTOR_TRANSPORT_TIMEOUT_MARGIN_MS = 5_000;
const EXECUTOR_TOOL_ERROR_PREFIX = "__DEVSPACE_EXECUTOR_TOOL_ERROR__:";

export type ExecutorToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ExecutorToolCallInput {
  path: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ExecutorToolCallResult {
  content: ExecutorToolContent[];
  isError?: boolean;
}

interface ExecutorCliEnvelope {
  ok?: boolean;
  data?: {
    content?: unknown;
  };
  error?: {
    code?: unknown;
    message?: unknown;
  };
}

interface ExecutorDaemonManifest {
  scopeDir?: unknown;
  connection?: {
    apiBaseUrl?: unknown;
    auth?: {
      kind?: unknown;
      token?: unknown;
    };
  };
}

export interface ExecutorMcpConnection {
  url: URL;
  token: string;
}

interface ExecutorTransportDispatcher {
  close(): Promise<void> | void;
}

interface ExecutorTransportFetchDependencies {
  createDispatcher?: (options: {
    headersTimeout: number;
    bodyTimeout: number;
  }) => ExecutorTransportDispatcher;
  fetch?: (
    input: string | URL,
    init?: RequestInit & { dispatcher?: ExecutorTransportDispatcher },
  ) => Promise<Response>;
}

export function createExecutorTransportFetch(
  toolTimeoutMs: number,
  dependencies: ExecutorTransportFetchDependencies = {},
): {
  fetch: typeof globalThis.fetch;
  close: () => Promise<void>;
} {
  const httpTimeoutMs = toolTimeoutMs + EXECUTOR_TRANSPORT_TIMEOUT_MARGIN_MS;
  const dispatcher = dependencies.createDispatcher?.({
    headersTimeout: httpTimeoutMs,
    bodyTimeout: httpTimeoutMs,
  }) ?? new Agent({
    headersTimeout: httpTimeoutMs,
    bodyTimeout: httpTimeoutMs,
  });
  const baseFetch = dependencies.fetch ?? (async (input, init) => {
    return await undiciFetch(input, {
      ...init,
      dispatcher,
    } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
  });

  return {
    fetch: (async (input, init) => {
      return await baseFetch(input instanceof URL ? input : String(input), {
        ...init,
        dispatcher,
      });
    }) as typeof globalThis.fetch,
    close: async () => {
      await dispatcher.close();
    },
  };
}

function normalizeScopePath(scopePath: string): string {
  const resolved = path.resolve(scopePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function parseExecutorDaemonManifest(
  manifest: ExecutorDaemonManifest,
  expectedScope: string,
): ExecutorMcpConnection {
  const manifestScope = typeof manifest.scopeDir === "string"
    ? normalizeScopePath(manifest.scopeDir)
    : undefined;
  if (!manifestScope || manifestScope !== normalizeScopePath(expectedScope)) {
    throw new Error("Executor daemon manifest scope does not match the governed production scope.");
  }

  const rawUrl = manifest.connection?.apiBaseUrl;
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new Error("Executor daemon manifest is missing the API base URL.");
  }
  const url = new URL(rawUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!(["127.0.0.1", "localhost", "::1"].includes(host))) {
    throw new Error("Executor daemon MCP endpoint must use an exact loopback host.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Executor daemon MCP endpoint must use HTTP or HTTPS.");
  }

  const authKind = manifest.connection?.auth?.kind;
  const token = manifest.connection?.auth?.token;
  if (authKind !== "bearer" || typeof token !== "string" || token.length === 0) {
    throw new Error("Executor daemon manifest is missing bearer authentication.");
  }

  return {
    url: new URL("/mcp", url),
    token,
  };
}

export function buildExecutorMcpExecuteCode(
  toolPath: string,
  toolArguments?: Record<string, unknown>,
): string {
  parseExecutorToolPath(toolPath);
  const pathLiteral = JSON.stringify(toolPath);
  const argsLiteral = JSON.stringify(toolArguments ?? {});
  return [
    `const result = await tools[${pathLiteral}](${argsLiteral});`,
    "if (!result.ok) {",
    `  emit({ type: "text", text: ${JSON.stringify(EXECUTOR_TOOL_ERROR_PREFIX)} + JSON.stringify(result.error) });`,
    "  return;",
    "}",
    "const content = result.data?.content;",
    "if (Array.isArray(content)) {",
    "  for (const item of content) emit(item);",
    "} else {",
    "  emit({ type: \"text\", text: JSON.stringify(result.data, null, 2) });",
    "}",
  ].join("\n");
}

export function executorScopedWrapperPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const scope = env.EXECUTOR_SCOPE_DIR?.trim();
  if (!scope || env.EXECUTOR_DATA_DIR?.trim()) return undefined;
  return path.join(path.resolve(scope), "scripts", "invoke-executor-scoped.ps1");
}

export function parseExecutorToolPath(toolPath: string): string[] {
  const segments = toolPath.split(".");
  if (segments.length < 4 || segments.some((segment) => !segment)) {
    throw new Error(
      "Executor tool path must be a full downstream path such as integration.user.connection.tool.",
    );
  }
  if (segments[0] === "executor") {
    throw new Error("Executor administrative tools are not allowed through this adapter.");
  }
  if (segments[1] !== "user" && segments[1] !== "org") {
    throw new Error("Executor tool path must include an explicit user or org owner segment.");
  }
  if (segments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    throw new Error("Executor tool path contains unsupported characters.");
  }
  return segments;
}

function mapContentItem(item: unknown): ExecutorToolContent {
  if (!item || typeof item !== "object") {
    throw new Error("Executor returned an invalid MCP content item.");
  }
  const candidate = item as Record<string, unknown>;
  if (candidate.type === "text" && typeof candidate.text === "string") {
    return { type: "text", text: candidate.text };
  }
  if (
    candidate.type === "image"
    && typeof candidate.data === "string"
    && candidate.data.length > 0
    && typeof candidate.mimeType === "string"
    && candidate.mimeType.startsWith("image/")
  ) {
    return {
      type: "image",
      data: candidate.data,
      mimeType: candidate.mimeType,
    };
  }
  throw new Error(`Unsupported Executor MCP content type: ${String(candidate.type ?? "unknown")}`);
}

export function mapExecutorMcpExecuteResult(content: unknown[]): ExecutorToolCallResult {
  const mapped = content.map(mapContentItem);
  if (
    mapped.length === 1
    && mapped[0]?.type === "text"
    && mapped[0].text.startsWith(EXECUTOR_TOOL_ERROR_PREFIX)
  ) {
    try {
      const parsed = JSON.parse(
        mapped[0].text.slice(EXECUTOR_TOOL_ERROR_PREFIX.length),
      ) as ExecutorCliEnvelope["error"];
      if (parsed && typeof parsed === "object") {
        const code = typeof parsed.code === "string"
          ? parsed.code
          : "executor_tool_error";
        const message = typeof parsed.message === "string"
          ? parsed.message
          : "Executor tool call failed.";
        return {
          isError: true,
          content: [{ type: "text", text: `${code}: ${message}` }],
        };
      }
    } catch {
      // Ordinary text output can legitimately contain non-JSON content.
    }
  }
  return { content: mapped };
}

export function parseExecutorCliOutput(stdout: string): ExecutorToolCallResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Executor returned no output.");
  }

  let parsed: ExecutorCliEnvelope;
  try {
    parsed = JSON.parse(trimmed) as ExecutorCliEnvelope;
  } catch {
    return { content: [{ type: "text", text: trimmed }] };
  }

  if (parsed.ok === false) {
    const code = typeof parsed.error?.code === "string" ? parsed.error.code : "executor_tool_error";
    const message = typeof parsed.error?.message === "string"
      ? parsed.error.message
      : "Executor tool call failed.";
    return {
      isError: true,
      content: [{ type: "text", text: `${code}: ${message}` }],
    };
  }

  if (parsed.ok !== true || !Array.isArray(parsed.data?.content)) {
    throw new Error("Executor returned an unexpected tool result envelope.");
  }

  return {
    content: parsed.data.content.map(mapContentItem),
  };
}

export async function invokeExecutorTool(
  input: ExecutorToolCallInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExecutorToolCallResult> {
  const wrapper = executorScopedWrapperPath(env);
  if (!wrapper) {
    throw new Error(
      "Executor media propagation requires EXECUTOR_SCOPE_DIR and refuses an active EXECUTOR_DATA_DIR.",
    );
  }
  await access(wrapper);
  parseExecutorToolPath(input.path);
  const scope = path.resolve(env.EXECUTOR_SCOPE_DIR!);
  const timeoutMs = input.timeoutMs ?? DEFAULT_EXECUTOR_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > DEFAULT_EXECUTOR_TIMEOUT_MS) {
    throw new Error("Executor tool timeout must be between 1000 and 600000 milliseconds.");
  }

  const manifestPath = path.join(os.homedir(), ".executor", "server-control", "server.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as ExecutorDaemonManifest;
  const connection = parseExecutorDaemonManifest(manifest, scope);
  const transportFetch = createExecutorTransportFetch(timeoutMs);
  const transport = new StreamableHTTPClientTransport(connection.url, {
    fetch: transportFetch.fetch,
    requestInit: {
      headers: {
        Authorization: `Bearer ${connection.token}`,
      },
    },
  });
  const client = new Client({
    name: "devspace-executor-adapter",
    version: "1.0.0",
  });

  try {
    await client.connect(transport);
    const result = await client.callTool(
      {
        name: "execute",
        arguments: {
          code: buildExecutorMcpExecuteCode(input.path, input.arguments),
        },
      },
      undefined,
      {
        timeout: timeoutMs,
        maxTotalTimeout: timeoutMs,
      },
    );
    if (!Array.isArray(result.content)) {
      throw new Error("Executor MCP execute returned an invalid content payload.");
    }
    const mapped = mapExecutorMcpExecuteResult(result.content);
    return {
      content: mapped.content,
      isError: result.isError === true || mapped.isError === true ? true : undefined,
    };
  } finally {
    await client.close().catch(() => undefined);
    await transportFetch.close().catch(() => undefined);
  }
}
