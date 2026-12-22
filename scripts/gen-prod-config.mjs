#!/usr/bin/env node
/**
 * 从 Secrets 仓的 ci/AnitCap-deploy.env 生成 config/prod.json。
 * 生产/开发使用同一套变量名：API_BASE / API_URL / API_KEY；环境由输出配置文件决定。
 * API_KEY 可留空（留空时由用户在扩展「设置」中手动填写）。
 * 用法：
 *   node scripts/gen-prod-config.mjs --env-file ../Secrets/ci/AnitCap-deploy.env --out config/prod.json
 * 或直接读取环境变量 API_BASE / API_KEY。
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
let apiBase = String(env.API_BASE || '').trim().replace(/\/+$/, '');
const apiKey = String(env.API_KEY || '').trim();

if (!apiBase) {
  console.error('缺少 API_BASE（请检查 Secrets 仓 ci/AnitCap-deploy.env）');
  process.exit(1);
}
if (!/^https:\/\//i.test(apiBase)) {
  console.error('生产 API_BASE 必须使用 https://');
  process.exit(1);
}
// 允许写成网关根地址或带 /api/v1；统一去掉 /api/v1，避免与 solvePath 重复拼接
apiBase = apiBase.replace(/\/api\/v1$/i, '');
if (apiKey && !/^mk_live_[A-Za-z0-9_-]+$/.test(apiKey)) {
  console.error('API_KEY 格式不正确（应以 mk_live_ 开头）');
  process.exit(1);
}

const outPath = path.resolve(args.out);
const templatePath = path.join(import.meta.dirname, '..', 'config/prod.example.json');
const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const config = {
  ...template,
  _note: '生产环境配置：由 GitHub Actions 从私有 Secrets 仓 ci/AnitCap-deploy.env 生成，禁止提交真实密钥',
  env: 'production',
  apiBase,
  apiKey,
  authHeader: 'X-Api-Key',
  solveMode: 'solve',
  solvePath: '/api/v1/captcha/solve'
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
console.log(`已生成生产配置：${path.relative(process.cwd(), outPath)}`);
console.log(
  `API_BASE=${apiBase} API_KEY=${apiKey ? `${apiKey.slice(0, 12)}***（已脱敏）` : '（空，由用户在扩展设置中填写）'}`
);
