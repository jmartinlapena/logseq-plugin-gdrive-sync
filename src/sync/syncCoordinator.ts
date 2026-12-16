import type { SyncPlan, SyncProgress, SyncRunResult } from "../types/sync";

export interface CoordinatorRequest {
  graphKey: string;
  trigger:
    | "manual"
    | "startup"
    | "focus"
    | "graph-change"
    | "db-change"
    | "periodic"
    | "hidden"
    | "confirm-initial";
  requireInitialLinkConfirmation?: boolean;
  approvedPlan?: SyncPlan;
  onProgress?: (progress: SyncProgress) => void;
}

export type SyncRunner = (
  request: CoordinatorRequest,
  signal: AbortSignal,
  notifyLocalMutation: () => void
) => Promise<SyncRunResult>;

interface GraphSession {
  graphKey: string;
  activePromise: Promise<SyncRunResult> | null;
  abortController: AbortController | null;
  pendingTrigger: CoordinatorRequest | null;
  suppressDbEventsUntil: number;
}

/**
 * Serializes sync executions per graph, coalesces burst triggers, prevents plugin-induced
 * local writes from causing feedback sync loops, and handles safe session handoff when
 * switching graphs in Logseq.
 */
export class SyncCoordinator {
  private sessions = new Map<string, GraphSession>();
  private activeGraphKey: string | null = null;

  constructor(
    private readonly runner: SyncRunner,
    private readonly selfWriteSuppressionMs = 2500,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  getActiveGraphKey(): string | null {
    return this.activeGraphKey;
  }

  private getOrCreateSession(graphKey: string): GraphSession {
    let session = this.sessions.get(graphKey);
    if (!session) {
      session = {
        graphKey,
        activePromise: null,
        abortController: null,
        pendingTrigger: null,
        suppressDbEventsUntil: 0,
      };
      this.sessions.set(graphKey, session);
    }
    return session;
  }

  isRunning(graphKey?: string): boolean {
    const key = graphKey ?? this.activeGraphKey;
    if (!key) return false;
    return Boolean(this.sessions.get(key)?.activePromise);
  }

  /**
   * Returns true if a Logseq DB change event fired because of the plugin's own local writes.
   */
  shouldIgnoreLocalChangeEvent(graphKey: string): boolean {
    const session = this.sessions.get(graphKey);
    if (!session) return false;
    return this.nowFn() < session.suppressDbEventsUntil;
  }

  /**
   * Safely hands off from the previous graph to a new graph:
   * cancels queued triggers and aborts/awaits any in-flight execution of the previous graph
   * BEFORE activating the new graph.
   */
  async activateGraph(newGraphKey: string): Promise<void> {
    if (this.activeGraphKey && this.activeGraphKey !== newGraphKey) {
      await this.cancelGraph(this.activeGraphKey);
    }
    this.activeGraphKey = newGraphKey;
    this.getOrCreateSession(newGraphKey);
  }

  async cancelGraph(graphKey: string): Promise<void> {
    const session = this.sessions.get(graphKey);
    if (!session) return;

    session.pendingTrigger = null;
    if (session.abortController) {
      session.abortController.abort();
    }
    if (session.activePromise) {
      try {
        await session.activePromise;
      } catch {
        // cancellation / error already settled
      }
    }
  }

  async dispose(): Promise<void> {
    const keys = Array.from(this.sessions.keys());
    await Promise.all(keys.map((k) => this.cancelGraph(k)));
    this.sessions.clear();
    this.activeGraphKey = null;
  }

  /**
   * Requests a sync for `request.graphKey`.
   * - If a sync is already running for that graph, coalesces into at most one queued follow-up
   *   and returns the in-flight promise (mutex).
   * - Automatically extends self-write suppression whenever the engine mutates local files.
   */
  async requestSync(request: CoordinatorRequest): Promise<SyncRunResult> {
    const session = this.getOrCreateSession(request.graphKey);

    if (this.activeGraphKey === null) {
      this.activeGraphKey = request.graphKey;
    }

    if (session.activePromise) {
      // Coalesce burst triggers: keep only the highest-priority pending trigger
      if (
        !session.pendingTrigger ||
        request.trigger === "manual" ||
        request.trigger === "confirm-initial"
      ) {
        session.pendingTrigger = request;
      }
      return session.activePromise;
    }

    return this.executeSession(session, request);
  }

  private async executeSession(
    session: GraphSession,
    initialRequest: CoordinatorRequest
  ): Promise<SyncRunResult> {
    let currentRequest: CoordinatorRequest | null = initialRequest;
    let lastResult: SyncRunResult | null = null;

    const runLoop = async (): Promise<SyncRunResult> => {
      while (currentRequest) {
        const req = currentRequest;
        currentRequest = null;

        const controller = new AbortController();
        session.abortController = controller;

        const notifyLocalMutation = () => {
          session.suppressDbEventsUntil = this.nowFn() + this.selfWriteSuppressionMs;
        };

        try {
          lastResult = await this.runner(req, controller.signal, notifyLocalMutation);
        } finally {
          session.abortController = null;
        }

        // If aborted (e.g. graph switch), do not drain follow-up triggers
        if (controller.signal.aborted) {
          session.pendingTrigger = null;
          break;
        }

        // If first link requires confirmation, pause and wait for explicit user approval
        if (lastResult.status === "needs-confirmation") {
          session.pendingTrigger = null;
          break;
        }

        if (session.pendingTrigger) {
          currentRequest = session.pendingTrigger;
          session.pendingTrigger = null;
        }
      }

      return lastResult!;
    };

    session.activePromise = runLoop().finally(() => {
      session.activePromise = null;
    });

    return session.activePromise;
  }
}
