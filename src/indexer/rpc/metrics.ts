/** Counts every JSON-RPC request the indexer issues, by method, plus log volume. */
export class RpcMetrics {
  readonly calls: Record<string, number> = {}
  logs = 0
  /** Calls packed into multicall aggregates (each aggregate is one `eth_call`). */
  batchedCalls = 0
  splits = 0
  retries = 0

  count(method: string, n = 1): void {
    this.calls[method] = (this.calls[method] ?? 0) + n
  }

  total(): number {
    return Object.values(this.calls).reduce((sum, n) => sum + n, 0)
  }

  snapshot(): RpcMetricsSnapshot {
    return {
      calls: { ...this.calls },
      total: this.total(),
      logs: this.logs,
      batchedCalls: this.batchedCalls,
      splits: this.splits,
      retries: this.retries
    }
  }

  /** Difference since an earlier snapshot, for per-day statistics. */
  since(before: RpcMetricsSnapshot): RpcMetricsSnapshot {
    const calls: Record<string, number> = {}
    for (const [method, n] of Object.entries(this.calls)) {
      const delta = n - (before.calls[method] ?? 0)
      if (delta) calls[method] = delta
    }
    return {
      calls,
      total: this.total() - before.total,
      logs: this.logs - before.logs,
      batchedCalls: this.batchedCalls - before.batchedCalls,
      splits: this.splits - before.splits,
      retries: this.retries - before.retries
    }
  }
}

export interface RpcMetricsSnapshot {
  calls: Record<string, number>
  total: number
  logs: number
  batchedCalls: number
  splits: number
  retries: number
}
