#!/usr/bin/env node
/**
 * 生成本地开发测试包（dist/AniCap-dev + dist/AniCap-vX.Y.Z-dev.zip）。
 *
 * 开发环境同样走正式 API：POST /api/v1/captcha/solve，X-Api-Key 鉴权、每次扣积分。
 * 真实 DEV_API_KEY 只从 Secrets 仓 ci/AnitCap-deploy.env 读取并写入 dist，绝不回写仓库 config/dev.json。
 *
 * 用法：
 *   node scripts/build-dev.mjs --env-file d:/work/Secrets/ci/AnitCap-deploy.env
 *   或设置环境变量 DEV_API_KEY / DEV_API_BASE 后直接运行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function parseArgs(argv) {
  const args = { envFile: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env-file') args.envFile = argv[++i] || '';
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
const envFile = args.envFile || process.env.ANICAP_ENV_FILE || '';
const env = envFile && fs.existsSync(envFile) ? loadEnvFile(envFile) : process.env;

let apiBase = String(env.DEV_API_BASE || env.DEV_API_URL || '').trim().replace(/\/+$/, '');
apiBase = apiBase.replace(/\/api\/v1$/i, '');
const apiKey = String(env.DEV_API_KEY || '').trim();

if (!apiBase) {
  console.error('缺少 DEV_API_BASE / DEV_API_URL（请检查 Secrets 仓 ci/AnitCap-deploy.env）');
  process.exit(1);
}
if (!/^https?:\/\//i.test(apiBase)) {
  console.error('DEV_API_BASE 必须以 http:// 或 https:// 开头');
  process.exit(1);
}
if (!/^mk_live_[A-Za-z0-9_-]+$/.test(apiKey)) {
  console.error('缺少有效 DEV_API_KEY（应以 mk_live_ 开头，请检查 Secrets 仓 ci/AnitCap-deploy.env）');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const devTemplate = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/dev.json'), 'utf8'));
const devConfig = {
  ...devTemplate,
  env: 'development',
  apiBase,
  apiKey,
  solveMode: 'solve',
  solvePath: '/api/v1/captcha/solve'
};

const stage = path.join(ROOT, 'dist/AniCap-dev');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'config'), { recursive: true });
for (const name of [
  'manifest.json',
  'background.js',
  'content.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'result.html',
  'result.css',
  'result.js',
  'README.md'
]) {
  fs.copyFileSync(path.join(ROOT, name), path.join(stage, name));
}
for (const dir of ['assets', 'vendor', 'config']) {
  fs.cpSync(path.join(ROOT, dir), path.join(stage, dir), { recursive: true });
}
fs.writeFileSync(path.join(stage, 'config/dev.json'), `${JSON.stringify(devConfig, null, 2)}\n`, 'utf8');

const zipName = `AniCap-v${manifest.version}-dev.zip`;
const zipPath = path.join(ROOT, 'dist', zipName);
for (const file of fs.readdirSync(path.join(ROOT, 'dist'))) {
  if (/^AniCap-v.*-dev\.zip$/.test(file)) fs.rmSync(path.join(ROOT, 'dist', file), { force: true });
}
execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zipPath}' -Force`], {
  stdio: 'inherit'
});

console.log(`已生成开发配置：dist/AniCap-dev/config/dev.json（env=development apiBase=${apiBase} key=${apiKey.slice(0, 12)}***）`);
console.log(`已生成开发测试包：dist/${zipName}`);
