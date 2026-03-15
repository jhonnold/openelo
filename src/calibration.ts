import { spawn, type ChildProcess } from "child_process";
import chalk from "chalk";
import type { EngineInfo } from "./executor.js";

const BENCH_DEPTH = 16;

export function scaleTc(tc: string, factor: number): string {
  const parts = tc.split("+");
  const scaled = parts.map((p) => (parseFloat(p) * factor).toFixed(2));
  return scaled.join("+");
}

export function measureNps(
  binaryPath: string,
  threads: string,
  hash: string,
  timeoutMs: number = 30000,
): Promise<number | null> {
  return new Promise((resolve) => {
    let resolved = false;
    let lastNps: number | null = null;
    let proc: ChildProcess;

    try {
      proc = spawn(binaryPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        proc.kill();
        resolve(null);
      }
    }, timeoutMs);

    const finish = (nps: number | null) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve(nps);
      }
    };

    let buffer = "";

    proc.stdout!.on("data", (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) {
        if (line === "uciok") {
          proc.stdin!.write(`setoption name Threads value ${threads}\n`);
          proc.stdin!.write(`setoption name Hash value ${hash}\n`);
          proc.stdin!.write("isready\n");
        } else if (line === "readyok") {
          proc.stdin!.write("position startpos\n");
          proc.stdin!.write(`go depth ${BENCH_DEPTH}\n`);
        } else {
          const match = line.match(/info depth (\d+) .*nps (\d+)/);
          if (match && parseInt(match[1]) === BENCH_DEPTH) {
            lastNps = parseInt(match[2]);
          }
        }

        if (line.startsWith("bestmove")) {
          proc.stdin!.write("quit\n");
          finish(lastNps);
        }
      }
    });

    proc.on("close", () => {
      finish(null);
    });

    proc.on("error", () => {
      finish(null);
    });

    proc.stdin!.write("uci\n");
  });
}

function mergeUciOptions(
  engineUci: Record<string, string> | null,
  commonUci: Record<string, string> | null,
): Record<string, string> {
  return { ...(engineUci ?? {}), ...(commonUci ?? {}) };
}

async function measureEngineFactor(
  name: string,
  binaryPath: string,
  threads: string,
  hash: string,
  concurrency: number,
  measureFn: typeof measureNps,
): Promise<number> {
  // Phase 1: single instance
  const singleNps = await measureFn(binaryPath, threads, hash);
  if (singleNps === null) {
    console.log(chalk.yellow(`Warning: TC calibration failed for ${name} (single), using factor 1.0`));
    return 1.0;
  }

  // Phase 2: concurrent instances
  const concurrentPromises = Array.from({ length: concurrency }, () =>
    measureFn(binaryPath, threads, hash),
  );
  const concurrentResults = await Promise.all(concurrentPromises);
  const validResults = concurrentResults.filter((n): n is number => n !== null);

  if (validResults.length === 0) {
    console.log(chalk.yellow(`Warning: TC calibration failed for ${name} (concurrent), using factor 1.0`));
    return 1.0;
  }

  const concurrentNps = validResults.reduce((a, b) => a + b, 0) / validResults.length;
  const factor = singleNps / concurrentNps;

  console.log(
    `  ${name}: single=${singleNps.toLocaleString()} concurrent=${Math.round(concurrentNps).toLocaleString()} (${factor.toFixed(2)}x)`,
  );

  return factor;
}

export async function calibrateTcScaling(
  engineA: EngineInfo,
  engineB: EngineInfo,
  concurrency: number,
  commonUci: Record<string, string> | null,
  measureFn: typeof measureNps = measureNps,
): Promise<number> {
  if (concurrency <= 1) return 1.0;

  const uciA = mergeUciOptions(engineA.engine_uci, commonUci);
  const uciB = mergeUciOptions(engineB.engine_uci, commonUci);
  const threadsA = uciA["Threads"] ?? "1";
  const hashA = uciA["Hash"] ?? "16";
  const threadsB = uciB["Threads"] ?? "1";
  const hashB = uciB["Hash"] ?? "16";

  const factorA = await measureEngineFactor(
    engineA.engine_name, engineA.binary_path, threadsA, hashA, concurrency, measureFn,
  );
  const factorB = await measureEngineFactor(
    engineB.engine_name, engineB.binary_path, threadsB, hashB, concurrency, measureFn,
  );

  const avgFactor = (factorA + factorB) / 2;
  const result = Math.max(1.0, avgFactor);

  console.log(`TC calibration: avg factor=${result.toFixed(2)}x`);

  return result;
}
