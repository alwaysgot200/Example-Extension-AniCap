#!/usr/bin/env node
/**
 * 从 Secrets 仓的 ci/AnitCap-deploy.env 生成 config/prod.json。
 * 生产变量与开发变量（DEV_*）命名对应：PROD_API_BASE / PROD_API_URL / PROD_API_KEY / PROD_API_SECRET。
 * 用法：
 *   node scripts/gen-prod-config.mjs --env-file ../Secrets/ci/AnitCap-deploy.env --out config/prod.json
 * 或直接读取环境变量 PROD_API_BASE / PROD_API_URL / PROD_API_KEY。
 */
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { envFile: '', out: 'config/prod.json' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--env-file') args.envFile = argv[++i] || '';
    else if (arg === '--out') args.out = argv[++i] || args.out;
  }
  return args;
}

function loadEnvFile(file) {
  const result = {};
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

const args = parseArgs(process.argv.slice(2));
const env = args.envFile ? loadEnvFile(args.envFile) : process.env;
let apiBase = String(env.PROD_API_BASE || env.PROD_API_URL || env.API_URL || env.API_BASE || '')
  .trim()
  .replace(/\/+$/, '');
const ptaKey = String(env.PROD_API_KEY || env.PTA_KEY || env.API_KEY || '').trim();

if (!apiBase) {
  console.error('缺少 PROD_API_BASE / PROD_API_URL（请检查 Secrets 仓 ci/AnitCap-deploy.env）');
  process.exit(1);
}
if (!/^https:\/\//i.test(apiBase)) {
  console.error('生产 PROD_API_BASE / PROD_API_URL 必须使用 https://');
  process.exit(1);
}
// 允许写成网关根地址或带 /api/v1；统一去掉 /api/v1，避免与 solvePath 重复拼接
apiBase = apiBase.replace(/\/api\/v1$/i, '');
if (!ptaKey || ptaKey.startsWith('__')) {
  console.error('缺少有效 PROD_API_KEY（请检查 Secrets 仓 ci/AnitCap-deploy.env）');
  process.exit(1);
}
if (!/^mk_live_[A-Za-z0-9_-]+$/.test(ptaKey)) {
  console.error('PROD_API_KEY 格式不正确（应以 mk_live_ 开头）');
  process.exit(1);
}

const outPath = path.resolve(args.out);
let template = {};
if (fs.existsSync(outPath)) {
  try {
    template = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  } catch {
    template = {};
  }
}
const config = {
  _note: '生产环境配置：由 GitHub Actions 从私有 Secrets 仓 ci/AnitCap-deploy.env 自动生成，禁止提交真实密钥',
  env: 'production',
  apiBase,
  apiKey: ptaKey,
  authHeader: 'X-Api-Key',
  solveMode: 'solve',
  solvePath: '/api/v1/captcha/solve',
  modelCode: template.modelCode || 'CT-0001',
  typeHint: template.typeHint || 'text'
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
console.log(`已生成生产配置：${path.relative(process.cwd(), outPath)}`);
console.log(`PROD_API_BASE=${apiBase} PROD_API_KEY=${ptaKey.slice(0, 12)}***（已脱敏）`);
