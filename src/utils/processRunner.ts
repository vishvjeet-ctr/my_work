import { spawn } from 'node:child_process';
import path from 'node:path';
import { getControlTowerContext } from '../controlTower/context.js';
import { recordActiveBoundaryCall } from '../controlTower/telemetryHooks.js';

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Spawns a binary with explicit args (no shell interpolation) and a hard timeout.
 * Automatically records Control Tower telemetry when executing FFmpeg/FFprobe inside an active context.
 */
export async function runBinary(
  command: string,
  args: string[],
  timeoutMs = 300_000
): Promise<ProcessResult> {
  const startedAt = new Date();
  const base = path.basename(command).toLowerCase();
  const isMediaBinary = base.includes('ffmpeg') || base.includes('ffprobe');
  const hasCtx = Boolean(getControlTowerContext());

  try {
    const result = await new Promise<ProcessResult>((resolve, reject) => {
      const child = spawn(command, args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          reject(new Error(`Process timed out after ${timeoutMs}ms: ${command}`));
        }
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ exitCode: code ?? 1, stdout, stderr });
        }
      });
    });

    if (isMediaBinary && hasCtx) {
      const provider = base.includes('ffprobe') ? 'ffprobe' : 'ffmpeg';
      await recordActiveBoundaryCall({
        provider,
        modelName: 'local-binary',
        toolName: `${provider}_exec`,
        startedAt,
        status: result.exitCode === 0 ? 'completed' : 'failed',
        inputSummary: `${provider} (${args.length} args)`,
        outputSummary: `exitCode=${result.exitCode}, stdout=${result.stdout.length}b, stderr=${result.stderr.length}b`,
        sanitizedInput: { argCount: args.length, sampleArgs: args.slice(0, 8) },
        sanitizedOutput: { exitCode: result.exitCode },
        costUsd: result.exitCode === 0 ? 0 : null,
        costAvailable: result.exitCode === 0,
        ...(result.exitCode !== 0
          ? { error: new Error(`${provider} exited ${result.exitCode}: ${result.stderr.slice(-300)}`) }
          : {}),
      }).catch(() => undefined);
    }

    return result;
  } catch (err) {
    if (isMediaBinary && hasCtx) {
      const provider = base.includes('ffprobe') ? 'ffprobe' : 'ffmpeg';
      await recordActiveBoundaryCall({
        provider,
        modelName: 'local-binary',
        toolName: `${provider}_exec`,
        startedAt,
        status: 'failed',
        inputSummary: `${provider} (${args.length} args)`,
        outputSummary: `${provider} process failure`,
        costUsd: null,
        costAvailable: false,
        error: err,
      }).catch(() => undefined);
    }
    throw err;
  }
}
