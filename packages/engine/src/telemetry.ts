export interface SpanRecord {
  spanName:
    | 'ingest.debounce'
    | 'gatekeeper.l0_l1'
    | 'proactive.pending_wait'
    | 'agent.reason_and_act'
    | 'hitl.card_lifecycle'
    | 'memory.reconcile';
  traceId: string;
  groupId?: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean | undefined>;
  recordedAt: number;
}

export interface ImplicitQualityMetrics {
  proactiveScheduled: number;
  proactiveFired: number;
  proactiveShadowLogged: number;
  proactiveCanceledByHuman: number;
  proactiveNegativeFeedback: number;
  pendingCancelRate: number;
  proactiveRejectionRate: number;
  inFlightAborts: number;
  mainAgentRuns: number;
  inFlightAbortRate: number;
  missedIntentRecoveries: number;
  l1IgnoreCount: number;
}

/**
 * 6-Stage OpenTelemetry-compatible Span Recorder & 5-Signal Implicit L1 Quality Monitor.
 * Never logs raw message bodies or PII inside Span attributes.
 */
export class TelemetryCollector {
  private readonly spans: SpanRecord[] = [];
  private proactiveScheduled = 0;
  private proactiveFired = 0;
  private proactiveShadowLogged = 0;
  private proactiveCanceledByHuman = 0;
  private proactiveNegativeFeedback = 0;
  private inFlightAborts = 0;
  private mainAgentRuns = 0;
  private missedIntentRecoveries = 0;
  private l1IgnoreCount = 0;

  recordSpan(span: Omit<SpanRecord, 'recordedAt'>): void {
    this.spans.push({ ...span, recordedAt: Date.now() });
  }

  markProactiveScheduled(): void {
    this.proactiveScheduled += 1;
  }

  markProactiveOutcome(outcome: 'fired' | 'canceled_by_human' | 'aborted_by_recall' | 'shadow_logged'): void {
    if (outcome === 'fired') this.proactiveFired += 1;
    else if (outcome === 'canceled_by_human') this.proactiveCanceledByHuman += 1;
    else if (outcome === 'shadow_logged') this.proactiveShadowLogged += 1;
    else if (outcome === 'aborted_by_recall') this.inFlightAborts += 1;
  }

  markProactiveNegativeFeedback(): void {
    this.proactiveNegativeFeedback += 1;
  }

  markMainAgentRun(abortedInFlight: boolean): void {
    this.mainAgentRuns += 1;
    if (abortedInFlight) this.inFlightAborts += 1;
  }

  markL1Ignore(): void {
    this.l1IgnoreCount += 1;
  }

  markMissedIntentRecovery(): void {
    this.missedIntentRecoveries += 1;
  }

  getSpans(traceId?: string): SpanRecord[] {
    return traceId ? this.spans.filter((s) => s.traceId === traceId) : [...this.spans];
  }

  getImplicitMetrics(): ImplicitQualityMetrics {
    const pendingCancelRate =
      this.proactiveScheduled > 0
        ? Number((this.proactiveCanceledByHuman / this.proactiveScheduled).toFixed(4))
        : 0;
    const proactiveRejectionRate =
      this.proactiveFired > 0
        ? Number((this.proactiveNegativeFeedback / this.proactiveFired).toFixed(4))
        : 0;
    const inFlightAbortRate =
      this.mainAgentRuns > 0 ? Number((this.inFlightAborts / this.mainAgentRuns).toFixed(4)) : 0;

    return {
      proactiveScheduled: this.proactiveScheduled,
      proactiveFired: this.proactiveFired,
      proactiveShadowLogged: this.proactiveShadowLogged,
      proactiveCanceledByHuman: this.proactiveCanceledByHuman,
      proactiveNegativeFeedback: this.proactiveNegativeFeedback,
      pendingCancelRate,
      proactiveRejectionRate,
      inFlightAborts: this.inFlightAborts,
      mainAgentRuns: this.mainAgentRuns,
      inFlightAbortRate,
      missedIntentRecoveries: this.missedIntentRecoveries,
      l1IgnoreCount: this.l1IgnoreCount
    };
  }
}
