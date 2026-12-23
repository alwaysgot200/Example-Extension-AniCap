#!/usr/bin/env node
/**
 * 生成本地开发测试包（dist/AntiCap-dev + dist/AntiCap-vX.Y.Z-dev.zip）。
 *
 * 开发环境同样走正式 API：POST /api/v1/captcha/solve，X-Api-Key 鉴权、每次扣积分。
 * 开发/生产使用同一套变量名：API_BASE / API_URL / API_KEY；环境由 config/dev.json 决定。
 * API_KEY 可留空（留空时由用户在扩展「设置」中手动填写）。
 * 真实 API_KEY 从 Secrets 仓 backup/AnitCap-dev.env（或环境变量）读取并写入 dist，
 * 仓库内 config/dev.example.json 仅为模板；本地 config/dev.json 已被 .gitignore 忽略。
 *
 * 用法：
 *   node scripts/build-dev.mjs --env-file d:/work/Secrets/backup/AnitCap-dev.env
 *   或设置环境变量 API_KEY / API_BASE 后直接运行。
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
const envFile =
  args.envFile ||
  process.env.ANTICAP_ENV_FILE || process.env.ANICAP_ENV_FILE ||
  (fs.existsSync('d:/work/Secrets/backup/AnitCap-dev.env') ? 'd:/work/Secrets/backup/AnitCap-dev.env' : '');
const env = envFile && fs.existsSync(envFile) ? loadEnvFile(envFile) : process.env;

let apiBase = String(env.API_BASE || '').trim().replace(/\/+$/, '');
apiBase = apiBase.replace(/\/api\/v1$/i, '');
const apiKey = String(env.API_KEY || '').trim();

if (!apiBase) {
  console.error('缺少 API_BASE（请检查 Secrets 仓 backup/AnitCap-dev.env，或通过 --env-file 指定）');
  process.exit(1);
}
if (!/^https?:\/\//i.test(apiBase)) {
  console.error('API_BASE 必须以 http:// 或 https:// 开头');
  process.exit(1);
}
if (apiKey && !/^mk_live_[A-Za-z0-9_-]+$/.test(apiKey)) {
  console.error('API_KEY 格式不正确（应以 mk_live_ 开头，请检查 Secrets 仓 backup/AnitCap-dev.env）');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const templatePath = path.join(ROOT, 'config/dev.example.json');
const devTemplate = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
const devConfig = {
  ...devTemplate,
  env: 'development',
  apiBase,
  apiKey,
  solveMode: 'solve',
  solvePath: '/api/v1/captcha/solve'
};

const stage = path.join(ROOT, 'dist/AntiCap-dev');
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
for (const dir of ['assets', 'vendor']) {
  fs.cpSync(path.join(ROOT, dir), path.join(stage, dir), { recursive: true });
}
fs.writeFileSync(path.join(stage, 'config/dev.json'), `${JSON.stringify(devConfig, null, 2)}\n`, 'utf8');

const zipName = `AntiCap-v${manifest.version}-dev.zip`;
const zipPath = path.join(ROOT, 'dist', zipName);
for (const file of fs.readdirSync(path.join(ROOT, 'dist'))) {
  if (/^AntiCap-v.*-dev\.zip$/.test(file)) fs.rmSync(path.join(ROOT, 'dist', file), { force: true });
}
execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zipPath}' -Force`], {
  stdio: 'inherit'
});

console.log(
  `已生成开发配置：dist/AntiCap-dev/config/dev.json（env=development apiBase=${apiBase} key=${
    apiKey ? `${apiKey.slice(0, 12)}***` : '空（用户手动填写）'
  }）`
);
console.log(`已生成开发测试包：dist/${zipName}`);
