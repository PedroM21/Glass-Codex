import { availableParallelism, cpus } from "node:os";
import { performance } from "node:perf_hooks";
import bcrypt from "bcryptjs";
import { ARGON2ID_COST, createArgon2idAdapter } from "../lib/argon2id-password";
import { BCRYPT_COST } from "../lib/password";
import { createPasswordService, type PasswordService } from "../lib/password-service";

const SAMPLES = 20;
const CONCURRENCY = 4;
const password = "Glass Codex benchmark — synthetic input only";
const candidates: { label: string; memoryMiB: number | null; service: Pick<PasswordService, "hashNew" | "verifyModern"> }[] = [
  {
    label: `bcrypt cost=${BCRYPT_COST}`,
    memoryMiB: null,
    service: {
      hashNew: (input) => bcrypt.hash(input, BCRYPT_COST),
      verifyModern: (input, stored) => bcrypt.compare(input, stored),
    },
  },
  ...[
    ARGON2ID_COST,
    { ...ARGON2ID_COST, memoryCost: 32 * 1024 },
    { ...ARGON2ID_COST, memoryCost: 64 * 1024 },
    { ...ARGON2ID_COST, memoryCost: 64 * 1024, timeCost: 3 },
  ].map((cost) => ({
    label: `Argon2id m=${cost.memoryCost / 1024}MiB t=${cost.timeCost} p=${cost.parallelism}`,
    memoryMiB: cost.memoryCost / 1024,
    service: createPasswordService(createArgon2idAdapter(cost)),
  })),
];

async function measure(operation: () => Promise<void>, concurrency: number) {
  const times: number[] = [];
  const started = performance.now();
  for (let i = 0; i < SAMPLES; i += concurrency) {
    await Promise.all(Array.from({ length: Math.min(concurrency, SAMPLES - i) }, async () => {
      const start = performance.now();
      await operation();
      times.push(performance.now() - start);
    }));
  }
  const elapsed = performance.now() - started;
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
  return {
    p50Ms: Number(percentile(0.5).toFixed(1)),
    p95Ms: Number(percentile(0.95).toFixed(1)),
    opsPerSecond: Number((SAMPLES / (elapsed / 1000)).toFixed(1)),
  };
}

async function main() {
  console.log({
    node: process.version, platform: process.platform, arch: process.arch,
    cpu: cpus()[0]?.model, availableParallelism: availableParallelism(),
    uvThreadpoolSize: process.env.UV_THREADPOOL_SIZE ?? "4 (default)",
    samplesPerOperation: SAMPLES,
  });
  const results = [];
  for (const candidate of candidates) {
    const { service } = candidate;
    const stored = await service.hashNew(password);
    const doHash = async () => { await service.hashNew(password); };
    const doVerify = async () => {
      if (!await service.verifyModern(password, stored)) throw new Error("Benchmark verification failed");
    };
    // Warm up both operations before collecting observations.
    await doHash();
    await doVerify();
    for (const concurrency of [1, CONCURRENCY]) {
      for (const [operation, worker] of [["hash", doHash], ["verify", doVerify]] as const) {
        results.push({
          profile: candidate.label, operation, concurrency,
          // Nominal Argon2 working memory if every operation runs simultaneously,
          // not measured total process RSS or a guarantee about scheduling.
          nominalMiB: candidate.memoryMiB === null ? "n/a" : candidate.memoryMiB * concurrency,
          ...await measure(worker, concurrency),
        });
      }
    }
  }
  console.table(results);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
