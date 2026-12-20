import { AsyncLocalStorage } from 'node:async_hooks';

export interface ControlTowerTelemetryContext {
  runId: string;
  parentRunId?: string;
  workflowId?: string;
  stageId?: string;
  agentId: string;
  workerId?: string;
  correlationId?: string;
}

const telemetryStorage = new AsyncLocalStorage<ControlTowerTelemetryContext>();

/**
 * Executes an async operation inside a bound Control Tower telemetry context so all
 * downstream adapters (LLM, Search, Image, TTS, FFmpeg, B2, Telegram, YouTube) attribute
 * ToolCallRecord and ExecutionEvent spans accurately to the active Run, Stage, and Agent.
 */
export function runWithControlTowerContext<T>(
  ctx: ControlTowerTelemetryContext,
  fn: () => Promise<T>
): Promise<T> {
  return telemetryStorage.run(ctx, fn);
}

/**
 * Returns the active Control Tower telemetry context, or undefined when running standalone/uninstrumented.
 */
export function getControlTowerContext(): ControlTowerTelemetryContext | undefined {
  return telemetryStorage.getStore();
}
