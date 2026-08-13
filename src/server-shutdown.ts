export interface ClosableHttpServer {
  close(callback: (error?: Error) => void): void;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

export interface ShutdownHttpServerOptions {
  httpDrainTimeoutMs?: number;
}

export async function shutdownHttpServer(
  httpServer: ClosableHttpServer,
  closeApplication: () => Promise<void>,
  options: ShutdownHttpServerOptions = {},
): Promise<void> {
  const httpDrainTimeoutMs = options.httpDrainTimeoutMs ?? 750;
  if (!Number.isFinite(httpDrainTimeoutMs) || httpDrainTimeoutMs < 0) {
    throw new Error("httpDrainTimeoutMs must be a non-negative finite number.");
  }

  let httpCloseError: unknown;
  const httpClosed = new Promise<void>((resolve, reject) => {
    httpServer.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  }).catch((error) => {
    httpCloseError = error;
  });

  let applicationCloseError: unknown;
  const applicationClosed = closeApplication().catch((error) => {
    applicationCloseError = error;
  });
  let timer: NodeJS.Timeout | undefined;
  const drainedGracefully = await Promise.race([
    httpClosed.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, httpDrainTimeoutMs, false);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (!drainedGracefully) {
    httpServer.closeIdleConnections?.();
    if (typeof httpServer.closeAllConnections !== "function") {
      throw new Error("HTTP server does not support bounded connection shutdown.");
    }
    httpServer.closeAllConnections();
  }

  await applicationClosed;
  await httpClosed;
  if (applicationCloseError) throw applicationCloseError;
  if (httpCloseError) throw httpCloseError;
}
