// M4 多次走查：连续运行 host-smoke（每次独立临时 DSH_HOME 与独立真实模型会话），
// 汇总每次通过与否、各错误码命中次数，写一份 summary 供 README 引用。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = process.argv[2];
if (!cli) {
  console.error('用法: node m4/host-repeat.mjs <dsh/lib/bin.js> [runs=3] [evidenceDir=m4/evidence]');
  process.exit(2);
}
const runs = Number(process.argv[3] ?? 3);
const dir = resolve(process.argv[4] ?? fileURLToPath(new URL('./evidence', import.meta.url)));
mkdirSync(dir, { recursive: true });
const hostSmoke = fileURLToPath(new URL('./host-smoke.mjs', import.meta.url));

const env = { ...process.env };
delete env.FSFT_M4_ROOT; // 每次都用一次性临时目录，避免多次共用现场

const results = [];
const denyCodes = {};
const auditCodes = {};
let allowTotal = 0;
for (let index = 1; index <= runs; index++) {
  const evidencePath = join(dir, `m4-host-smoke-run${index}.json`);
  const started = Date.now();
  const child = spawnSync(process.execPath, [hostSmoke, cli, evidencePath], { stdio: 'inherit', env });
  const elapsedMs = Date.now() - started;
  const passed = child.status === 0;
  const report = existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, 'utf8')) : null;
  // 真实模型/网关偶发失败（如 PI_AI_ERROR）导致子代理中途死掉：与 FSFT 断言失败分开归类。
  const providerDown = report !== null && /PI_AI_ERROR/u.test(JSON.stringify(report));
  const row = {
    index, evidence: `m4-host-smoke-run${index}.json`, exitCode: child.status, passed, elapsedMs,
    failureKind: passed ? null : (providerDown ? 'provider:PI_AI_ERROR' : 'assertion-or-runtime'),
    sessionId: report?.sessionId ?? null, taskId: report?.taskId ?? null,
    auditEntries: report?.audit?.length ?? 0,
    sessions: (report?.sessions ?? []).map(s => ({
      runtimeName: s.runtimeName, preset: s.preset, modelSteps: s.modelSteps,
      tools: s.tools.length, errorCodes: s.toolErrors.map(e => e.code).filter(Boolean),
    })),
    files: report?.files ?? null,
    ...(report?.runError ? { runError: report.runError } : {}),
  };
  results.push(row);
  if (report) {
    for (const entry of report.audit ?? []) {
      if (entry.decision === 'allow') allowTotal += 1;
      else auditCodes[entry.code] = (auditCodes[entry.code] ?? 0) + 1;
    }
    const sessionCodes = new Set((report.sessions ?? []).flatMap(s => s.toolErrors.map(e => e.code)));
    for (const code of sessionCodes) if (code) denyCodes[code] = (denyCodes[code] ?? 0) + 1;
  }
}

const summary = {
  generatedAt: new Date().toISOString(), node: process.version, platform: process.platform,
  cli: resolve(cli), runs, passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length,
  providerFailures: results.filter(r => r.failureKind === 'provider:PI_AI_ERROR').length,
  audit: { allowTotal, denyByCode: auditCodes },
  modelVisibleDenyRuns: denyCodes, // 会话 tool/result 里出现该错误码的“运行数”
  results,
};
writeFileSync(join(dir, 'm4-host-smoke-summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(`M4 repeat: ${summary.passed}/${runs} passed`);
if (summary.failed > 0) process.exit(1);