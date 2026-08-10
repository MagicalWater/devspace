import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_EXECUTOR_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_EXECUTOR_TIMEOUT_MS = 10 * 60 * 1_000;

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

async function collectProcessOutput(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new Error("Executor tool call timed out."));
      }
    }, timeoutMs);
    timer.unref();

    const consume = (target: Buffer[]) => (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_EXECUTOR_OUTPUT_BYTES) {
        child.kill();
        if (!settled) {
          settled = true;
          reject(new Error("Executor tool result exceeded the bridge output limit."));
        }
        return;
      }
      target.push(chunk);
    };

    child.stdout.on("data", consume(stdout));
    child.stderr.on("data", consume(stderr));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode,
      });
    });
  });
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
  const segments = parseExecutorToolPath(input.path);
  const scope = path.resolve(env.EXECUTOR_SCOPE_DIR!);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "devspace-executor-call-"));
  const timeoutMs = input.timeoutMs ?? DEFAULT_EXECUTOR_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > DEFAULT_EXECUTOR_TIMEOUT_MS) {
    throw new Error("Executor tool timeout must be between 1000 and 600000 milliseconds.");
  }

  try {
    const args = ["-NoProfile", "-File", wrapper, "call", ...segments];
    if (input.arguments !== undefined) {
      const inputPath = path.join(tempDir, "arguments.json");
      await writeFile(inputPath, JSON.stringify(input.arguments), { encoding: "utf8", mode: 0o600 });
      args.push(`@${inputPath}`);
    }

    const result = await collectProcessOutput("pwsh", args, scope, timeoutMs);
    if (result.exitCode !== 0) {
      throw new Error(`Governed Executor call exited with code ${result.exitCode ?? "unknown"}.`);
    }
    return parseExecutorCliOutput(result.stdout);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
