#!/usr/bin/env node
import fs from "node:fs";
import { createModerator } from "../dist/index.js";
import { BENCH_CASES } from "./cases.mjs";

const DEFAULT_MODELS = [
  "baseten/bison-1",
  "baseten/groundhog-1",
  "liquid/d1.3-ultra",
  "perplexity/pplx-decider-v1.3",
  "perplexity/pplx-decider-flash-v1.3",
  "microsoft/decision-1.1",
  "typesafe-ai/jev-1.14.0",
];

const ZDR_MODELS = new Set([
  "baseten/bison-1",
  "baseten/groundhog-1",
  "microsoft/decision-1.1",
  "typesafe-ai/jev-1.14.0",
]);

function parseArgs(argv) {
  const opts = { models: DEFAULT_MODELS, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--models" && argv[i + 1]) {
      opts.models = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    }
  }
  return opts;
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) break;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function isPass(tc, callOnId) {
  if (tc.expect === null) return callOnId === null;
  if (tc.expect === "any") return callOnId !== null;
  return callOnId === tc.expect;
}

async function main() {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (!apiKey) {
    console.error("Missing AI_GATEWAY_API_KEY environment variable.");
    process.exit(1);
  }

  const { models, out } = parseArgs(process.argv.slice(2));
  const jobs = [];
  for (const model of models) {
    const moderator = createModerator({ model, apiKey });
    for (const tc of BENCH_CASES) {
      jobs.push({ model, moderator, tc });
    }
  }

  console.error(`Running ${jobs.length} live decisions (${models.length} models × ${BENCH_CASES.length} cases)...`);

  const rows = await mapPool(jobs, 10, async ({ model, moderator, tc }) => {
    try {
      const turn = await moderator.decide({
        room: tc.room,
        agents: tc.agents,
        ...(tc.humans ? { humans: tc.humans } : {}),
        messages: tc.messages,
      });
      const callOn = turn.callOn?.id ?? null;
      return {
        ok: true,
        model,
        id: tc.id,
        category: tc.category,
        expect: tc.expect,
        callOn,
        pass: isPass(tc, callOn),
        pAgent: turn.scores?.respondent.agent ?? null,
        latencyMs: turn.scores?.latencyMs ?? 0,
        costUsd: turn.scores?.costUsd ?? 0,
      };
    } catch (err) {
      return {
        ok: false,
        model,
        id: tc.id,
        category: tc.category,
        expect: tc.expect,
        callOn: null,
        pass: false,
        pAgent: null,
        latencyMs: 0,
        costUsd: 0,
        error: String(err?.message ?? err),
      };
    }
  });

  const categories = [...new Set(BENCH_CASES.map((c) => c.category))];
  const summary = models.map((model) => {
    const mRows = rows.filter((r) => r.model === model);
    const passed = mRows.filter((r) => r.pass).length;
    const errors = mRows.filter((r) => !r.ok).length;
    const lats = mRows.filter((r) => r.ok).map((r) => r.latencyMs).sort((a, b) => a - b);
    const totalCost = mRows.reduce((s, r) => s + r.costUsd, 0);
    const per1M = mRows.length > 0 ? (totalCost / mRows.length) * 1_000_000 : 0;
    const byCategory = {};
    for (const cat of categories) {
      const cRows = mRows.filter((r) => r.category === cat);
      byCategory[cat] = `${cRows.filter((r) => r.pass).length}/${cRows.length}`;
    }
    return {
      model,
      zdr: ZDR_MODELS.has(model) ? "Yes" : "No",
      passed,
      total: mRows.length,
      pct: Math.round((passed / mRows.length) * 100),
      errors,
      p50: percentile(lats, 50),
      p95: percentile(lats, 95),
      totalCost,
      per1M,
      byCategory,
    };
  });

  summary.sort((a, b) => b.passed - a.passed || a.per1M - b.per1M);

  const totalCostAll = rows.reduce((s, r) => s + r.costUsd, 0);
  const totalErrors = rows.filter((r) => !r.ok).length;

  console.log(`\n### ai-moderator Decision-Model Benchmark (${BENCH_CASES.length} cases × ${models.length} models, total cost $${totalCostAll.toFixed(5)}, errors: ${totalErrors})\n`);
  console.log(
    `| Model | Score | ZDR | p50 / p95 | Est $/1M | ${categories.join(" | ")} |`,
  );
  console.log(
    `|---|---:|:---:|---:|---:|${categories.map(() => "---:").join("|")}|`,
  );
  for (const s of summary) {
    const cats = categories.map((c) => s.byCategory[c]).join(" | ");
    console.log(
      `| \`${s.model}\` | **${s.passed}/${s.total}** (${s.pct}%) | ${s.zdr} | ${s.p50} / ${s.p95}ms | $${s.per1M.toFixed(0)} | ${cats} |`,
    );
  }

  if (out) {
    fs.writeFileSync(
      out,
      JSON.stringify({ generatedAt: new Date().toISOString(), cases: BENCH_CASES.length, totalCostAll, summary, rows }, null, 2),
    );
    console.error(`\nSaved raw results to ${out}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
