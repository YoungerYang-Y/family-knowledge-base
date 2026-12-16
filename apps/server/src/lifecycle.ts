import type { Context, MiddlewareHandler } from 'hono';

export interface ClosableServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
}

export interface ShutdownOutcome {
  drained: boolean;
  remainingTasks: number;
  remainingServers?: number;
}

/**
 * 协调 HTTP 服务、在途写入（含异步 L2 加密与提案入库）、后台巡检及在线备份快照的优雅停机排空（v1.7 §2.5）。
 */
export class ServerLifecycleCoordinator {
  private draining = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  private shutdownPromise: Promise<ShutdownOutcome> | null = null;

  isDraining(): boolean {
    return this.draining;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** 登记已受理的任务，确保停机流程等待任务完成后再锁定密钥环与关闭数据库。 */
  trackTask<T>(fn: () => Promise<T> | T): Promise<T> {
    const p = Promise.resolve().then(fn);
    this.inFlight.add(p);
    const cleanup = (): void => {
      this.inFlight.delete(p);
    };
    p.then(cleanup, cleanup);
    return p;
  }

  /**
   * Hono 排空中介：进入停机排空后对新的写请求与 `/mcp` 调用返回 503（含既有 Keep-Alive 连接），
   * 对已受理的在途请求持续追踪直至完成，并在响应结束前标记关闭连接。
   */
  httpMiddleware(opts: { blockAllDuringDrain?: boolean } = {}): MiddlewareHandler {
    return async (c: Context, next) => {
      const method = c.req.method.toUpperCase();
      const isHealth = method === 'GET' && c.req.path === '/health';
      const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

      if (this.draining && !isHealth && (opts.blockAllDuringDrain || isMutation || c.req.path === '/mcp')) {
        c.header('Connection', 'close');
        return c.json(
          { code: 'ERR_SERVER_SHUTTING_DOWN', message: '服务正在停机排空，不再受理新写入请求' },
          503,
        );
      }

      if (isHealth) {
        await next();
        return;
      }

      await this.trackTask(async () => {
        await next();
        if (this.draining) {
          c.header('Connection', 'close');
        }
      });
    };
  }

  /**
   * 幂等优雅停机：重复收到 SIGTERM / SIGINT 时复用同一次停机流程；
   * 仅当全部 HTTP 服务关闭回调已触发且所有在途任务结束后才调用 onDrained 关库，
   * 任一服务关闭超时或仍有在途任务时均拒绝提前关库并返回 drained: false。
   */
  shutdown(opts: {
    drainTimeoutMs?: number;
    stopAccepting?: () => void;
    servers?: ClosableServer[];
    onDrained: () => void;
    onTimeout?: (remainingTasks: number, remainingServers: number) => void;
  }): Promise<ShutdownOutcome> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.draining = true;
    opts.stopAccepting?.();

    const drainTimeoutMs = opts.drainTimeoutMs ?? 25_000;
    const servers = opts.servers ?? [];
    let openServersCount = servers.length;
    let onDrainedCalled = false;

    const closeServer = (srv: ClosableServer): Promise<void> =>
      new Promise((resolve) => {
        let settled = false;
        const markClosed = (): void => {
          if (settled) return;
          settled = true;
          openServersCount = Math.max(0, openServersCount - 1);
          resolve();
        };
        try {
          srv.closeIdleConnections?.();
          srv.close(() => markClosed());
        } catch {
          markClosed();
        }
      });

    const closeIdleSockets = (): void => {
      for (const srv of servers) {
        try {
          srv.closeIdleConnections?.();
        } catch {
          // 忽略关闭空闲连接时的瞬时异常
        }
      }
    };

    const waitForDrain = async (): Promise<void> => {
      const serverClosures = Promise.allSettled(servers.map(closeServer));
      while (this.inFlight.size > 0) {
        await Promise.allSettled([...this.inFlight]);
      }
      // 在途请求结束后其 Keep-Alive 连接会转为空闲，再次主动关闭以防反代长连接拖慢 server.close()
      closeIdleSockets();
      await serverClosures;
      while (this.inFlight.size > 0) {
        await Promise.allSettled([...this.inFlight]);
      }
    };

    this.shutdownPromise = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        waitForDrain().then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), drainTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);

      if (timedOut || this.inFlight.size > 0 || openServersCount > 0) {
        const remaining = this.inFlight.size;
        const remainingServers = openServersCount;
        opts.onTimeout?.(remaining, remainingServers);
        return {
          drained: false,
          remainingTasks: remaining,
          ...(remainingServers > 0 ? { remainingServers } : {}),
        };
      }

      if (!onDrainedCalled) {
        onDrainedCalled = true;
        opts.onDrained();
      }
      return { drained: true, remainingTasks: 0 };
    })();

    return this.shutdownPromise;
  }
}
