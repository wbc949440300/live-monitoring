// 直播间爬取与录制 - 桥接服务（TS/Node 版）
// 与 Python 版 API 契约完全一致（响应包裹 {code,message,data,timestamp}），前端零改动。
// 零运行时依赖：node:http + 全局 fetch + ffmpeg 子进程。
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  APP_DIR, WEB_DIST, CONFIG, ROOMS_FILE,
  rooms, saveConfig, getRoot, setRoot, rootSource, resetRoot, envRoot, roomKey,
  type RoomCfg,
} from './config.js';
import { probe, ProbeError } from './douyin.js';
import { findFfmpeg, findFfprobe } from './ffmpeg.js';
import { Supervisor } from './recorder.js';
import { buildTimeline } from './timeline.js';
import { latestRecordingTime } from './recording-time.js';
import { buildHlsSegments, hlsSequenceFor, ensureHlsInit, HLS_INIT_NAME } from './hls.js';
import {
  acquireInstanceLock, describeLockOwner,
  type LockHandle, type LockResult,
} from './instance-lock.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = parseInt(process.env.PORT || '8765', 10);
const PROBE_CACHE_TTL_S = 30;
const PROBE_TIMEOUT_S = 15;
// 监控房间上限：超过后轮询间隔会显著拉长，探测流量也线性增长，
// 因此给一个明确上限而不是让用户无限添加后体验骤降。
const MAX_ROOMS = 20;
// 整时合并粒度默认值。15 分钟在"文件数量"和"复盘定位"之间比较平衡：
// 每小时 4 个文件；改成 1 分钟会让合并频率高到追不上录制。
const MERGE_MINUTES_DEFAULT = 15;
// 单次探测（含平台内部重试）的总时长上限；超时后中断请求并返回降级结果
const PROBE_HARD_TIMEOUT_MS = Math.min(120_000, Math.max(10_000,
  Math.floor(Number(process.env.LIVE_MONITOR_PROBE_TIMEOUT_S || 40)) * 1000));
// 默认不开放跨域；开发/独立前端场景通过环境变量显式放行
const CORS_ORIGINS = new Set(
  (process.env.LIVE_MONITOR_CORS_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean),
);

// 访问令牌：默认本地回环可不设；非回环监听强制要求，避免无鉴权暴露录像与配置
const AUTH_TOKEN = (process.env.LIVE_MONITOR_TOKEN || '').trim();
// 受信任内网部署可设 LIVE_MONITOR_ALLOW_ANY_ORIGIN=1 关闭来源校验（令牌仍是访问门槛）
const ALLOW_ANY_ORIGIN = /^(1|true|yes)$/i.test((process.env.LIVE_MONITOR_ALLOW_ANY_ORIGIN || '').trim());
// 浏览器只保存随机会话 ID，长期令牌不再写入 Cookie
const AUTH_COOKIE = 'lm_session';
const LEGACY_AUTH_COOKIE = 'lm_auth';
const SESSION_ID_RE = /^[a-f0-9]{64}$/;
const TRUST_PROXY = /^(1|true|yes)$/i.test((process.env.LIVE_MONITOR_TRUST_PROXY || '').trim());
const FORCE_SECURE_COOKIE = /^(1|true|yes)$/i.test((process.env.LIVE_MONITOR_COOKIE_SECURE || '').trim());
const REQUIRE_HTTPS = /^(1|true|yes)$/i.test((process.env.LIVE_MONITOR_REQUIRE_HTTPS || '').trim());
const TLS_CERT_FILE = (process.env.LIVE_MONITOR_TLS_CERT || '').trim();
const TLS_KEY_FILE = (process.env.LIVE_MONITOR_TLS_KEY || '').trim();
const TLS_ENABLED = !!(TLS_CERT_FILE || TLS_KEY_FILE);
const TLS_PASSPHRASE = process.env.LIVE_MONITOR_TLS_PASSPHRASE || '';
let TLS_OPTIONS: https.ServerOptions | null = null;
if (TLS_ENABLED && (!TLS_CERT_FILE || !TLS_KEY_FILE)) {
  console.error('* 启用 TLS 时必须同时设置 LIVE_MONITOR_TLS_CERT 和 LIVE_MONITOR_TLS_KEY');
  process.exit(1);
}
if (TLS_ENABLED) {
  try {
    TLS_OPTIONS = {
      cert: fs.readFileSync(path.resolve(TLS_CERT_FILE)),
      key: fs.readFileSync(path.resolve(TLS_KEY_FILE)),
      ...(TLS_PASSPHRASE ? { passphrase: TLS_PASSPHRASE } : {}),
    };
  } catch (e) {
    console.error('* TLS 证书/私钥读取失败：' + (e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
}
if (REQUIRE_HTTPS && !TLS_ENABLED && !TRUST_PROXY) {
  console.error('* LIVE_MONITOR_REQUIRE_HTTPS=1 但未启用 TLS，也未设置 LIVE_MONITOR_TRUST_PROXY=1（HTTPS 反代）');
  process.exit(1);
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(process.env[name]));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const SESSION_TTL_S = envInt('LIVE_MONITOR_SESSION_HOURS', 168, 1, 24 * 30) * 3600;
const LOGIN_MAX_FAILS = envInt('LIVE_MONITOR_LOGIN_MAX_FAILS', 5, 1, 1000);
const LOGIN_WINDOW_MS = envInt('LIVE_MONITOR_LOGIN_WINDOW_S', 900, 30, 86400) * 1000;
const LOGIN_BLOCK_MS = envInt('LIVE_MONITOR_LOGIN_BLOCK_S', 900, 30, 86400) * 1000;

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.');
}
if (!AUTH_TOKEN && !isLoopbackHost(HOST)) {
  console.error('* 监听地址 ' + HOST + ' 不是回环地址，必须设置 LIVE_MONITOR_TOKEN 后再启动');
  process.exit(1);
}
if (TRUST_PROXY && !AUTH_TOKEN) {
  console.error('* LIVE_MONITOR_TRUST_PROXY=1 时必须同时设置 LIVE_MONITOR_TOKEN，避免反代绕过鉴权');
  process.exit(1);
}
if (AUTH_TOKEN && AUTH_TOKEN.length < 16) {
  console.warn('* 警告：LIVE_MONITOR_TOKEN 长度较短，建议使用至少 16 位随机字符串');
}
if (AUTH_TOKEN && !isLoopbackHost(HOST)) {
  console.warn('* 提示：当前为 HTTP 监听，会话 Cookie 在传输中不加密；'
    + '请配置 TLS（LIVE_MONITOR_TLS_CERT/KEY）或使用 HTTPS 反向代理，并建议设置 LIVE_MONITOR_REQUIRE_HTTPS=1');
}

// ---------- 统一响应包裹 ----------
function ok(data: unknown): { code: number; message: string; data: unknown; timestamp: number } {
  return { code: 200, message: 'ok', data, timestamp: Date.now() };
}
function bad(msg: string, code = 400) {
  return { code, message: msg, data: null, timestamp: Date.now() };
}

// ---------- 路径安全工具（Windows / Linux 通用） ----------
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PLATFORM_RE = /^[A-Za-z0-9_-]{1,32}$/;

function decodeSafeParam(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const value = decodeURIComponent(raw);
    return SAFE_ID_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 房间可能出现在多个平台上：优先用请求里显式给出的 platform，
// 否则取配置中第一条匹配（保持旧行为）。返回值始终经过白名单校验。
function platformOf(rid: string, hint?: string | null): string {
  const wanted = hint == null ? '' : String(hint).trim().toLowerCase();
  if (wanted) {
    const configured = rooms().some(r => String(r.rid) === rid
      && String(r.platform || 'douyin').toLowerCase() === wanted);
    if (configured && SAFE_PLATFORM_RE.test(wanted)) return wanted;
  }
  const raw = rooms().find(r => String(r.rid) === rid)?.platform;
  const value = raw == null ? 'douyin' : String(raw);
  return SAFE_PLATFORM_RE.test(value) ? value : 'douyin';
}

// 房间目录：rid 已白名单校验，再对最终路径做一次根目录约束
function roomDirOf(rid: string, platformHint?: string | null): string | null {
  if (!SAFE_ID_RE.test(rid)) return null;
  const root = path.resolve(getRoot());
  const dir = path.resolve(root, platformOf(rid, platformHint), rid);
  return isWithin(root, dir) ? dir : null;
}

// 从查询参数取平台提示（URL 保持 /api/rooms/{rid}，平台作为可选参数以免破坏旧链接）
function platformHint(req: http.IncomingMessage): string | null {
  try {
    const value = new URL(req.url || '/', 'http://x').searchParams.get('platform');
    if (!value) return null;
    const lower = value.trim().toLowerCase();
    return SAFE_PLATFORM_RE.test(lower) ? lower : null;
  } catch {
    return null;
  }
}

// 回放文件只允许顶层 mp4 或 hourly/mp4；realpath 防止符号链接逃逸
function resolveRecordingFile(roomDir: string, rel: string): string | null {
  const target = path.resolve(roomDir, rel);
  if (!isWithin(roomDir, target)) return null;
  try {
    const realRoot = fs.realpathSync(path.resolve(getRoot()));
    const realBase = fs.realpathSync(roomDir);
    const realTarget = fs.realpathSync(target);
    if (!isWithin(realRoot, realBase) || !isWithin(realBase, realTarget)) return null;
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

function safeRecordingRel(parts: string[]): string | null {
  const isMp4 = (name: string) => !name.startsWith('.') && /^[^\\/]+\.mp4$/i.test(name);
  if (parts.length === 1 && isMp4(parts[0])) return parts[0];
  if (parts.length === 2 && parts[0] === 'hourly' && isMp4(parts[1])) return 'hourly/' + parts[1];
  return null;
}

// ---------- 访问鉴权（随机会话 Cookie / Bearer / 查询令牌） ----------
const sessions = new Map<string, number>();
let lastSessionPrune = 0;

function pruneSessions(now = Date.now(), force = false): void {
  if (!force && now - lastSessionPrune < 60_000) return;
  lastSessionPrune = now;
  for (const [sid, exp] of sessions) {
    if (exp <= now) sessions.delete(sid);
  }
  while (sessions.size > 5000) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

function createSession(): string {
  const now = Date.now();
  pruneSessions(now, sessions.size > 1000);
  const sid = randomBytes(32).toString('hex');
  sessions.set(sid, now + SESSION_TTL_S * 1000);
  return sid;
}

function sessionValid(sid: string): boolean {
  const exp = sessions.get(sid);
  if (!exp) return false;
  if (exp <= Date.now()) {
    sessions.delete(sid);
    return false;
  }
  return true;
}

function tokenMatches(value: string | null | undefined): boolean {
  if (!AUTH_TOKEN || !value) return false;
  const a = Buffer.from(value, 'utf8');
  const b = Buffer.from(AUTH_TOKEN, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(req: http.IncomingMessage, name: string): string | null {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function firstHeader(req: http.IncomingMessage, name: string): string {
  return String(req.headers[name] || '').split(',')[0].trim();
}

function normalizeIp(value: string): string {
  const v = value.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return v.startsWith('::ffff:') ? v.slice(7) : v;
}

function clientIp(req: http.IncomingMessage): string {
  if (TRUST_PROXY) {
    const forwarded = firstHeader(req, 'x-forwarded-for');
    if (forwarded) return normalizeIp(forwarded).slice(0, 100);
    const real = firstHeader(req, 'x-real-ip');
    if (real) return normalizeIp(real).slice(0, 100);
  }
  return normalizeIp(String(req.socket.remoteAddress || 'unknown'));
}

function isProxiedRequest(req: http.IncomingMessage): boolean {
  return !!(
    req.headers['forwarded']
    || req.headers['x-forwarded-for']
    || req.headers['x-real-ip']
    || req.headers['x-forwarded-host']
    || req.headers['x-forwarded-proto']
  );
}

function hostnameOf(value: string): string {
  const raw = value.trim().toLowerCase();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw;
  }
  return raw.split(':')[0];
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  if ((req.socket as unknown as { encrypted?: boolean }).encrypted) return true;
  if (TRUST_PROXY) {
    const proto = firstHeader(req, 'x-forwarded-proto').toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

function isSecureRequest(req: http.IncomingMessage): boolean {
  return FORCE_SECURE_COOKIE || isHttpsRequest(req);
}

function sessionCookieHeader(req: http.IncomingMessage, sid: string): string {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return AUTH_COOKIE + '=' + sid
    + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_TTL_S + secure;
}

function clearCookieHeader(req: http.IncomingMessage, name: string): string {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return name + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; '
    + 'Expires=Thu, 01 Jan 1970 00:00:00 GMT' + secure;
}

type AuthResult = { kind: 'session'; sid: string } | { kind: 'header' } | { kind: 'query' };

function requestAuth(req: http.IncomingMessage): AuthResult | null {
  const sid = cookieValue(req, AUTH_COOKIE);
  if (sid && SESSION_ID_RE.test(sid) && sessionValid(sid)) return { kind: 'session', sid };
  const header = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (m && tokenMatches(m[1].trim())) return { kind: 'header' };
  try {
    const u = new URL(req.url || '/', 'http://x');
    if (tokenMatches(u.searchParams.get('token'))) return { kind: 'query' };
  } catch { /* ignore */ }
  return null;
}

// ---------- 登录失败限速（按客户端 IP，窗口内超过阈值临时封禁） ----------
type LoginFailure = { count: number; firstAt: number; blockedUntil: number };
const loginFailures = new Map<string, LoginFailure>();

function loginRetryAfter(ip: string): number {
  const state = loginFailures.get(ip);
  if (!state) return 0;
  const now = Date.now();
  if (state.blockedUntil > now) return Math.ceil((state.blockedUntil - now) / 1000);
  if (now - state.firstAt >= LOGIN_WINDOW_MS) loginFailures.delete(ip);
  return 0;
}

function recordLoginFailure(ip: string): number {
  const now = Date.now();
  let state = loginFailures.get(ip);
  if (!state || now - state.firstAt >= LOGIN_WINDOW_MS) {
    state = { count: 0, firstAt: now, blockedUntil: 0 };
    loginFailures.set(ip, state);
  }
  state.count += 1;
  if (state.count >= LOGIN_MAX_FAILS) state.blockedUntil = now + LOGIN_BLOCK_MS;
  pruneLoginFailures(now);
  return state.blockedUntil > now ? Math.ceil((state.blockedUntil - now) / 1000) : 0;
}

function clearLoginFailures(ip: string): void {
  loginFailures.delete(ip);
}

function pruneLoginFailures(now: number): void {
  if (loginFailures.size < 2000) return;
  for (const [ip, state] of loginFailures) {
    if (state.blockedUntil <= now && now - state.firstAt >= LOGIN_WINDOW_MS) loginFailures.delete(ip);
  }
  while (loginFailures.size > 5000) {
    const oldest = loginFailures.keys().next().value;
    if (!oldest) break;
    loginFailures.delete(oldest);
  }
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function requestHost(req: http.IncomingMessage): string {
  const forwarded = TRUST_PROXY ? firstHeader(req, 'x-forwarded-host') : '';
  return (forwarded || String(req.headers.host || '')).trim().toLowerCase();
}

function isSameOrigin(req: http.IncomingMessage, origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.host.toLowerCase() === requestHost(req);
  } catch {
    return false;
  }
}

function isJsonRequest(req: http.IncomingMessage): boolean {
  return String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => (
    ch === '&' ? '&amp;'
      : ch === '<' ? '&lt;'
        : ch === '>' ? '&gt;'
          : ch === '"' ? '&quot;'
            : '&#39;'
  ));
}

function loginPageHtml(error = ''): string {
  const errorHtml = error ? '<p class="err">' + escapeHtml(error) + '</p>' : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>直播间爬取与录制 · 登录</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { display: flex; align-items: center; justify-content: center;
    background: #f5f6fa; color: #303133;
    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }
  .card { width: min(420px, calc(100vw - 40px)); background: #fff; border-radius: 14px;
    padding: 32px 30px; box-shadow: 0 12px 40px rgba(48,38,100,.12); }
  .brand { font-size: 19px; font-weight: 700; color: #2c2846; }
  .tip { margin: 12px 0 20px; color: #7a7f90; font-size: 13px; line-height: 1.7; }
  label { display: block; margin-bottom: 8px; font-size: 13px; font-weight: 600; color: #2c2846; }
  input { width: 100%; height: 40px; padding: 0 12px; border: 1px solid #dcdfe6;
    border-radius: 8px; font-size: 14px; outline: none; }
  input:focus { border-color: #7b5cf5; box-shadow: 0 0 0 3px rgba(123,92,245,.12); }
  button { width: 100%; height: 40px; margin-top: 16px; border: none; border-radius: 8px;
    background: #7b5cf5; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #6a4de0; }
  .err { margin: 0 0 14px; padding: 8px 10px; border-radius: 8px;
    background: #fff1f0; color: #d4380d; font-size: 12.5px; }
</style>
</head>
<body>
<main class="card">
  <div class="brand">直播间爬取与录制</div>
  <p class="tip">服务已启用访问令牌。请输入环境变量 <b>LIVE_MONITOR_TOKEN</b> 的值后继续。登录只会换取临时会话，令牌不会写入浏览器 Cookie。</p>
  ${errorHtml}
  <form method="POST" action="/api/login">
    <label for="token">访问令牌</label>
    <input id="token" name="token" type="password" autocomplete="off" autofocus required>
    <button type="submit">进入监控台</button>
  </form>
</main>
</body>
</html>`;
}

function serveLoginPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  error = '',
  status = error ? 401 : 200,
  retryAfterS = 0,
): void {
  const html = loginPageHtml(error);
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(html)),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  };
  if (retryAfterS > 0) headers['Retry-After'] = String(retryAfterS);
  res.writeHead(status, headers);
  if ((req.method || 'GET').toUpperCase() === 'HEAD') { res.end(); return; }
  res.end(html);
}

function denyUnauthorized(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  const accept = String(req.headers.accept || '');
  if ((req.method || '') === 'GET' && !pathname.startsWith('/api/') && accept.includes('text/html')) {
    serveLoginPage(req, res);
    return;
  }
  sendJson(res, 401, bad('需要访问令牌', 401));
}

function sendLoginRateLimited(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  retryAfterS: number,
  wantsJson: boolean,
): void {
  const minutes = Math.max(1, Math.ceil(retryAfterS / 60));
  const message = '登录尝试过多，请 ' + minutes + ' 分钟后再试';
  if (wantsJson) {
    res.setHeader('Retry-After', String(retryAfterS));
    sendJson(res, 429, bad(message, 429));
    return;
  }
  serveLoginPage(req, res, message, 429, retryAfterS);
}

async function handleLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!AUTH_TOKEN) {
    sendJson(res, 400, bad('服务未启用访问令牌', 400));
    return;
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const wantsJson = contentType.includes('application/json')
    || String(req.headers.accept || '').includes('application/json');
  const ip = clientIp(req);
  const retryAfter = loginRetryAfter(ip);
  if (retryAfter > 0) {
    sendLoginRateLimited(req, res, retryAfter, wantsJson);
    return;
  }
  let token = '';
  try {
    const raw = await readBody(req);
    if (contentType.includes('application/json')) {
      const body = JSON.parse(raw || '{}');
      token = String((body && body.token) || '').trim();
    } else {
      token = String(new URLSearchParams(raw).get('token') || '').trim();
    }
  } catch {
    token = '';
  }
  if (!tokenMatches(token)) {
    const blockedFor = recordLoginFailure(ip);
    if (blockedFor > 0) {
      sendLoginRateLimited(req, res, blockedFor, wantsJson);
      return;
    }
    if (wantsJson) sendJson(res, 401, bad('访问令牌不正确', 401));
    else serveLoginPage(req, res, '访问令牌不正确');
    return;
  }
  clearLoginFailures(ip);
  const sid = createSession();
  res.setHeader('Set-Cookie', [
    sessionCookieHeader(req, sid),
    clearCookieHeader(req, LEGACY_AUTH_COOKIE),
  ]);
  if (wantsJson) {
    sendJson(res, 200, ok({ authenticated: true }));
    return;
  }
  res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
  res.end();
}

function handleLogout(req: http.IncomingMessage, res: http.ServerResponse): void {
  const sid = cookieValue(req, AUTH_COOKIE);
  if (sid && SESSION_ID_RE.test(sid)) sessions.delete(sid);
  res.setHeader('Set-Cookie', [
    clearCookieHeader(req, AUTH_COOKIE),
    clearCookieHeader(req, LEGACY_AUTH_COOKIE),
  ]);
  sendJson(res, 200, ok({ logged_out: true }));
}

// ---------- 探测缓存（有限并发 + 同房间去重 + 30s TTL + 写回共享） ----------
const probeCache = new Map<string, { t: number; info: Record<string, unknown> }>();
const PROBE_CONCURRENCY = (() => {
  const value = Math.floor(Number(process.env.LIVE_MONITOR_PROBE_CONCURRENCY || 3));
  return Number.isFinite(value) ? Math.min(8, Math.max(1, value)) : 3;
})();
let activeProbes = 0;
const probeWaiters: Array<() => void> = [];
const probeInflight = new Map<string, Promise<Record<string, unknown>>>();

async function withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeProbes >= PROBE_CONCURRENCY) {
    await new Promise<void>(resolve => probeWaiters.push(resolve));
  }
  activeProbes += 1;
  try {
    return await fn();
  } finally {
    activeProbes -= 1;
    const next = probeWaiters.shift();
    if (next) next();
  }
}

function configuredAlias(rid: string): string {
  return String(rooms().find(r => String(r.rid) === rid)?.alias || '').trim();
}

async function probeFresh(room: Record<string, unknown>): Promise<Record<string, unknown>> {
  const rid = String(room.rid || '');
  const platform = String(room.platform || 'douyin').toLowerCase();
  const key = roomKey(platform, rid);
  const existing = probeInflight.get(key);
  if (existing) return existing;
  // 整次探测（含平台重试）的硬上限：超时后中断底层请求并返回降级结果，
  // 避免一次卡死的探测让所有等待同一房间的请求一起干等到外层超时。
  const ac = new AbortController();
  const hardTimer = setTimeout(() => ac.abort(), PROBE_HARD_TIMEOUT_MS);
  const run = withProbeSlot(async () => {
    const base: Record<string, unknown> = {
      rid, platform,
      // /api/discover 只带 rid/platform 探测，不能把空别名写回共享缓存
      alias: String(room.alias || configuredAlias(rid) || ''),
      title: '', anchor_name: '',
      status: 'UNKNOWN', viewer_count: 0, like_count: 0,
      last_live_at: null, recording: false, note: '',
    };
    try {
      const snap = await probe(rid, ac.signal);
      base['title'] = snap.title;
      base['anchor_name'] = snap.anchorName;
      base['status'] = snap.status;
      base['viewer_count'] = snap.viewerCount;
      base['like_count'] = snap.likeCount;
      base['_best_flv'] = snap.bestFlv;
      base['_best_hls'] = snap.bestHls;
    } catch (e) {
      const name = e instanceof ProbeError ? e.code : e instanceof Error ? e.name : 'Error';
      base['note'] = name === 'ABORTED'
        ? 'TIMEOUT: 探测超时（' + Math.round(PROBE_HARD_TIMEOUT_MS / 1000) + 's），稍后自动重试'
        : name + ': ' + (e instanceof Error ? e.message : String(e));
      if (name !== 'ABORTED') console.error('[probe-fail]', key, name, e instanceof Error ? e.message : e);
    }
    return base;
  }).finally(() => {
    clearTimeout(hardTimer);
    probeInflight.delete(key);
  });
  probeInflight.set(key, run);
  return run;
}

function publicOf(info: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(info)) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

async function probeFreshShared(room: Record<string, unknown>): Promise<Record<string, unknown>> {
  const info = await probeFresh(room);
  probeCache.set(roomKey(room.platform, room.rid), { t: Date.now(), info });
  return info;
}

// 过期缓存先返回、后台刷新：避免 /api/rooms 被串行探测拖到超时
const probeRefreshing = new Set<string>();
function refreshProbeInBackground(room: Record<string, unknown>): void {
  if (!room.rid) return;
  const key = roomKey(room.platform, room.rid);
  if (probeRefreshing.has(key)) return;
  probeRefreshing.add(key);
  void probeFreshShared(room)
    .catch(() => undefined)
    .finally(() => probeRefreshing.delete(key));
}

function recentSegment(segDir: string, withinS = 180): boolean {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(segDir)) {
      if (!name.endsWith('.mp4')) continue;
      if (now - fs.statSync(path.join(segDir, name)).mtimeMs < withinS * 1000) return true;
    }
  } catch { /* ignore */ }
  return false;
}

async function probeRoom(room: Record<string, unknown>, fresh = false): Promise<Record<string, unknown>> {
  const rid = String(room.rid || '');
  const platform = String(room.platform || 'douyin');
  const cached = probeCache.get(roomKey(platform, rid));
  let base: Record<string, unknown>;
  if (!fresh && cached) {
    base = cached.info;
    if (Date.now() - cached.t >= PROBE_CACHE_TTL_S * 1000) refreshProbeInBackground(room);
  } else {
    base = await probeFreshShared(room);
  }
  const out = publicOf(base);
  // 别名以 rooms.json 为准，避免共享探测缓存被无别名的调用覆盖
  out['alias'] = String(room.alias || configuredAlias(rid) || out['alias'] || '');
  const segDir = path.join(getRoot(), platform, rid);
  const lock = path.join(segDir, '.record.lock');
  const supRecording = RECORDER !== null && RECORDER.isRecordingOf(platform, rid);
  out['recording'] = supRecording || fs.existsSync(lock) || recentSegment(segDir);
  if (out['recording'] && out['status'] === 'LIVE') out['status'] = 'RECORDING';
  const lastActive = latestRecordingTime(segDir);
  if (lastActive) {
    out['last_live_at'] = lastActive;
  } else if (out['status'] === 'LIVE' || out['status'] === 'RECORDING') {
    out['last_live_at'] = Date.now();
  }
  if (RECORDER !== null) {
    const note = RECORDER.noteOf(platform, rid);
    if (note) out['note'] = note;
  }
  return out;
}

// ---------- 内置录制器 ----------
let RECORDER: Supervisor | null = null;
let shuttingDown = false;
let restartChain: Promise<void> | null = null;

// 路径切换在后台重启，避免设置请求被整时合并的 stop() 长时间阻塞
function restartRecorderInBackground(): void {
  if (!RECORDER || restartChain) return;
  const oldRecorder = RECORDER;
  restartChain = (async () => {
    try { await oldRecorder.stop(); } catch { /* ignore */ }
    if (shuttingDown) return;
    RECORDER = createSupervisor();
    RECORDER.start();
  })().finally(() => { restartChain = null; });
}

// 轮询间隔随房间数自适应：单房间保持配置值（默认 12s，发现开播最快）；
// 房间多时串行轮询会互相拖慢，且每个房间一次探测要下载约 1MB 页面，
// 间隔过密会堆积请求、增加被抖音限流的概率。因此房间越多间隔越长。
const POLL_INTERVAL_BY_ROOMS: Array<{ rooms: number; seconds: number }> = [
  { rooms: 20, seconds: 60 },
  { rooms: 15, seconds: 45 },
  { rooms: 10, seconds: 30 },
  { rooms: 6, seconds: 20 },
];

function effectivePollIntervalS(): number {
  const configured = Math.max(3, Math.round(Number(CONFIG.poll_interval_s ?? 12)) || 12);
  const count = rooms().length;
  const tier = POLL_INTERVAL_BY_ROOMS.find(t => count >= t.rooms);
  if (!tier) return configured;
  // 只放宽、不压缩：用户显式设了更大的值则尊重用户
  const auto = Math.max(configured, tier.seconds);
  if (auto !== configured) {
    console.log('* 当前监控 ' + count + ' 个房间，轮询间隔自动调整为 ' + auto
      + 's（房间多时避免串行探测互相拖慢；可在 rooms.json 调大 poll_interval_s）');
  }
  return auto;
}

function createSupervisor(): Supervisor {
  return new Supervisor({
    roomsGetter: () => rooms() as unknown as Array<Record<string, unknown>>,
    probeFn: probeFreshShared,
    recordingsRoot: getRoot(),
    pollIntervalS: effectivePollIntervalS(),
    segmentSeconds: Number(CONFIG.segment_seconds ?? 10),
    recordDefault: CONFIG.record_default !== false,
    mergeSecondsFn: () => Math.max(1, Math.round(Number(CONFIG.merge_minutes ?? MERGE_MINUTES_DEFAULT))) * 60,
    retentionDaysFn: () => Math.min(3650, Math.max(0, Math.floor(Number(CONFIG.retention_days ?? 0) || 0))),
    minFreeGbFn: () => Math.min(100000, Math.max(0, Number(CONFIG.min_free_gb ?? 0) || 0)),
  });
}

// ---------- HTTP 基础 ----------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function pipeFile(stream: fs.ReadStream, res: http.ServerResponse): void {
  // 文件可能在 stat 与 open 之间被整时合并移走，不能让流错误成为未捕获异常
  stream.on('error', () => { if (!res.destroyed) res.destroy(); });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// 带 Range 支持的文件发送（回放拖动进度条必需）
function sendFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string, mime: string, cacheCtl = 'no-store'): void {
  let st: fs.Stats;
  try { st = fs.statSync(filePath); } catch {
    sendJson(res, 404, { code: 404, message: '文件不存在', data: null, timestamp: Date.now() });
    return;
  }
  const isHead = req.method === 'HEAD';
  const range = String(req.headers.range || '');
  const baseHeaders: Record<string, string> = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheCtl,
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && (m[1] !== '' || m[2] !== '')) {
    let start: number;
    let end: number;
    if (m[1] === '') { // 后缀范围：bytes=-N
      const n = parseInt(m[2], 10);
      start = Math.max(0, st.size - n);
      end = st.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1);
    }
    if (Number.isNaN(start) || start >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + st.size, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
      'Content-Length': end - start + 1,
    });
    if (isHead) { res.end(); return; }
    pipeFile(fs.createReadStream(filePath, { start, end }), res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size });
  if (isHead) { res.end(); return; }
  pipeFile(fs.createReadStream(filePath), res);
}

// ---------- 静态托管 web/dist ----------
function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, bad('非法路径', 400));
    return;
  }
  if (rel === '/') rel = '/index.html';
  const webRoot = path.resolve(WEB_DIST);
  const target = path.resolve(webRoot, '.' + rel);
  if (!isWithin(webRoot, target)) {
    sendJson(res, 403, bad('forbidden', 403));
    return;
  }
  try {
    const st = fs.statSync(target);
    if (st.isFile()) {
      sendFile(req, res, target, MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'no-cache');
      return;
    }
  } catch { /* fallthrough */ }
  // 无扩展名的未知路径回退 index.html（SPA 习惯）；其余 404
  if (!path.extname(rel)) {
    const index = path.join(webRoot, 'index.html');
    try { sendFile(req, res, index, MIME['.html'], 'no-cache'); return; } catch { /* ignore */ }
  }
  sendJson(res, 404, bad('not found', 404));
}

// ---------- 快照（最新已完成分段抽帧，JPEG；15s 缓存 + 并发去重 + 失败退回上一帧） ----------
const SNAP_TTL_S = 15;
const snapCache = new Map<string, { t: number }>();
const snapGen = new Map<string, Promise<boolean>>();

function ffmpegBin(): string {
  // 解析失败（例如 PATH 中只有不可信目录）时直接上抛：回退裸名会再次按同一条 PATH
  // 解析到那个文件，等于绕过白名单。调用方已有 try/catch。
  return findFfmpeg();
}

function genSnapshot(segDir: string, seg: string): Promise<boolean> {
  return new Promise(resolve => {
    const out = path.join(segDir, '.snap.jpg');
    const tmp = path.join(segDir, '.snap.tmp.jpg');
    // findFfmpeg() 可能在 PATH 只含不可信目录时抛错：必须转成"抽帧失败"，
    // 否则会从 Promise 执行器里抛出、整个快照请求 500
    let bin: string;
    try {
      bin = ffmpegBin();
    } catch {
      resolve(false);
      return;
    }
    const proc = spawn(bin, ['-y', '-ss', '1', '-i', seg, '-frames:v', '1', '-q:v', '5', tmp],
      { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      finish(false);
    }, 10_000);
    proc.on('error', () => { clearTimeout(timer); finish(false); });
    proc.on('close', rc => {
      clearTimeout(timer);
      try {
        if (rc === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
          fs.renameSync(tmp, out);   // 原子替换，绝不出现半截 JPEG
          finish(true);
          return;
        }
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      } catch { /* ignore */ }
      finish(false);
    });
  });
}

async function handleSnapshot(req: http.IncomingMessage, res: http.ServerResponse, rid: string): Promise<void> {
  const segDir = roomDirOf(rid, platformHint(req));
  if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return; }
  let segs: string[] = [];
  try {
    segs = fs.readdirSync(segDir).filter(n => n.endsWith('.mp4')).sort();
  } catch { segs = []; }
  if (!segs.length) { sendJson(res, 404, bad('暂无直播画面', 404)); return; }
  const now = Date.now();
  let pick = segs[segs.length - 1];
  try { // 优先取已写完的段（mtime 早于 2s），避免读到写了一半的文件
    if (now - fs.statSync(path.join(segDir, pick)).mtimeMs < 2000 && segs.length > 1) {
      pick = segs[segs.length - 2];
    }
  } catch { /* ignore */ }
  const frame = path.join(segDir, '.snap.jpg');
  const frameOk = (): boolean => {
    try { return fs.existsSync(frame) && fs.statSync(frame).size > 0; } catch { return false; }
  };
  const snapKey = rid + '@' + (segDir ? path.basename(path.dirname(segDir)) : '');
  const hit = snapCache.get(snapKey);
  if (hit && Date.now() - hit.t < SNAP_TTL_S * 1000 && frameOk()) {
    sendFile(req, res, frame, 'image/jpeg');
    return;
  }
  // 并发去重：同房间只允许一个抽帧任务，其余直接回当前帧（宁可略旧也不黑屏）
  let gen = snapGen.get(snapKey);
  if (!gen) {
    gen = genSnapshot(segDir, path.join(segDir, pick)).finally(() => snapGen.delete(snapKey));
    snapGen.set(snapKey, gen);
  }
  let good = false;
  try { good = await Promise.race([gen, new Promise<boolean>(r => setTimeout(() => r(false), 12_000))]); } catch { good = false; }
  // 抽帧完成后必须重新 stat：首次请求时生成前 frameOk 必然为 false
  if (good && frameOk()) {
    snapCache.set(snapKey, { t: Date.now() });
    sendFile(req, res, frame, 'image/jpeg');
    return;
  }
  // 抽帧失败：退回上一帧，实在没有才 404
  if (frameOk()) { sendFile(req, res, frame, 'image/jpeg'); return; }
  sendJson(res, 404, bad('暂无直播画面', 404));
}

// ---------- API 路由 ----------
const APP_LOCK_PATH = path.join(path.dirname(ROOMS_FILE), '.instance.lock');
let appLock: LockHandle | null = null;
let rootLock: LockHandle | null = null;
let rootLockRoot = '';

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function lockPathForRoot(root: string): string {
  return path.join(path.resolve(root), '.live-monitor.lock');
}

function lockFailureMessage(label: string, result: LockResult): string {
  if (result.ok) return '';
  if (result.reason === 'busy') return label + '已被占用（' + describeLockOwner(result.owner) + '）';
  return label + '获取失败：' + (result.message || '未知错误');
}

function acquireRootLockFor(root: string): { handle: LockHandle | null; error: string } {
  const result = acquireInstanceLock(lockPathForRoot(root), 'recordings');
  if (result.ok) return { handle: result.handle, error: '' };
  return { handle: null, error: lockFailureMessage('录制目录实例锁', result) };
}

function acquireInitialLocks(): boolean {
  const configResult = acquireInstanceLock(APP_LOCK_PATH, 'config');
  if (!configResult.ok) {
    console.error('* ' + lockFailureMessage('配置实例锁', configResult));
    console.error('* 同一安装目录只允许运行一个服务进程，本进程退出');
    return false;
  }
  appLock = configResult.handle;

  const root = path.resolve(getRoot());
  const rootResult = acquireRootLockFor(root);
  if (!rootResult.handle) {
    console.error('* ' + rootResult.error);
    console.error('* 同一录制目录同时只能运行一个实例，本进程退出');
    appLock.release();
    appLock = null;
    return false;
  }
  rootLock = rootResult.handle;
  rootLockRoot = root;
  return true;
}

function releaseInstanceLocks(): void {
  if (rootLock) {
    rootLock.release();
    rootLock = null;
    rootLockRoot = '';
  }
  if (appLock) {
    appLock.release();
    appLock = null;
  }
}

function settingsSnapshot(): Record<string, unknown> {
  const env = envRoot();
  return {
    recordings_root: getRoot(),
    source: rootSource(),
    default_root: resetRoot(),
    env_root: env || null,
    env_locked: !!env,
    merge_minutes: Math.max(1, Math.round(Number(CONFIG.merge_minutes ?? MERGE_MINUTES_DEFAULT))),
    retention_days: Math.max(0, Math.floor(Number(CONFIG.retention_days ?? 0) || 0)),
    min_free_gb: Math.max(0, Math.round(Number(CONFIG.min_free_gb ?? 0) * 10) / 10 || 0),
  };
}

// ---------- 录像硬删除（只动已合并的 hourly 成品及其源分段归档） ----------
const HOURLY_FILE_RE = /^\d{8}-\d{6}\.mp4$/;

type DeleteResult = { deleted_files: number; freed_bytes: number; failed: string[]; skipped_files?: number };

function deleteError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

async function unlinkRegularFile(file: string, acc: DeleteResult): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    await fs.promises.unlink(file);
    acc.deleted_files += 1;
    acc.freed_bytes += st.size;
    return true;
  } catch {
    return false;
  }
}

async function treeUsage(dir: string): Promise<{ files: number; bytes: number }> {
  let st: fs.Stats;
  try { st = await fs.promises.lstat(dir); } catch { return { files: 0, bytes: 0 }; }
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) return { files: 0, bytes: 0 };
  if (st.isFile()) return { files: 1, bytes: st.size };
  let entries: fs.Dirent[] = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return { files: 0, bytes: 0 }; }
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = await treeUsage(path.join(dir, entry.name));
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      try {
        const child = await fs.promises.lstat(path.join(dir, entry.name));
        if (child.isFile()) { files += 1; bytes += child.size; }
      } catch { /* ignore */ }
    }
  }
  return { files, bytes };
}

async function removePartsTree(segDir: string, stem: string, acc: DeleteResult): Promise<void> {
  const partsRoot = path.join(segDir, 'parts');
  const dir = path.join(partsRoot, stem);
  if (!isWithin(partsRoot, dir)) return;
  try {
    const st = await fs.promises.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    const usage = await treeUsage(dir);
    await fs.promises.rm(dir, { recursive: true, force: true });
    acc.deleted_files += usage.files;
    acc.freed_bytes += usage.bytes;
  } catch { /* 已被清理或正被占用 */ }
}

async function removeHourlyRecording(segDir: string, name: string): Promise<DeleteResult> {
  if (!HOURLY_FILE_RE.test(name)) throw deleteError(400, '只能删除已合并的 hourly 录像');
  const stem = name.slice(0, -4);
  const hourlyDir = path.join(segDir, 'hourly');
  if (fs.existsSync(path.join(hourlyDir, name + '.part'))
    || fs.existsSync(path.join(hourlyDir, '.concat-' + stem + '.txt'))) {
    throw deleteError(409, '该录像正在合并，请稍后再试');
  }
  const real = resolveRecordingFile(segDir, 'hourly/' + name);
  if (!real) throw deleteError(404, '录像不存在');
  const acc: DeleteResult = { deleted_files: 0, freed_bytes: 0, failed: [] };
  try {
    const st = await fs.promises.lstat(real);
    if (!st.isFile()) throw deleteError(404, '录像不存在');
    await fs.promises.unlink(real);
    acc.deleted_files += 1;
    acc.freed_bytes += st.size;
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    throw deleteError(409, '录像正在被占用，删除失败：' + (e instanceof Error ? e.message : String(e)));
  }
  await unlinkRegularFile(path.join(hourlyDir, stem + '.meta.json'), acc);
  await removePartsTree(segDir, stem, acc);
  return acc;
}

async function removeAllHourlyRecordings(segDir: string): Promise<DeleteResult> {
  const hourlyDir = path.join(segDir, 'hourly');
  let entries: fs.Dirent[] = [];
  try { entries = await fs.promises.readdir(hourlyDir, { withFileTypes: true }); } catch { /* no hourly */ }
  if (entries.some(entry => entry.isFile()
    && (entry.name.endsWith('.part') || entry.name.startsWith('.concat-')))) {
    throw deleteError(409, '整时合并正在进行，请稍后再试');
  }
  const acc: DeleteResult = { deleted_files: 0, freed_bytes: 0, failed: [] };
  for (const entry of entries) {
    if (!entry.isFile() || !HOURLY_FILE_RE.test(entry.name)) continue;
    try {
      const one = await removeHourlyRecording(segDir, entry.name);
      acc.deleted_files += one.deleted_files;
      acc.freed_bytes += one.freed_bytes;
    } catch {
      acc.failed.push(entry.name);
    }
  }
  if (!acc.failed.length) {
    // 所有成品都已删除，源分段归档也一起清掉；失败时保留，避免成品与归档状态不一致
    const partsRoot = path.join(segDir, 'parts');
    try {
      const st = await fs.promises.lstat(partsRoot);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        const usage = await treeUsage(partsRoot);
        await fs.promises.rm(partsRoot, { recursive: true, force: true });
        acc.deleted_files += usage.files;
        acc.freed_bytes += usage.bytes;
      }
    } catch { /* no parts */ }
    try {
      const rest = await fs.promises.readdir(hourlyDir, { withFileTypes: true });
      for (const entry of rest) {
        if (entry.isFile() && entry.name.endsWith('.meta.json')) {
          await unlinkRegularFile(path.join(hourlyDir, entry.name), acc);
        }
      }
    } catch { /* ignore */ }
  }
  return acc;
}

// 清理尚未合并的顶层 10s 分段：保留正在写入的最新分段和刚结束的分段，避免删到 ffmpeg 当前输出
function rawSegmentGuardMs(): number {
  const segSeconds = RECORDER ? RECORDER.segmentSeconds : Number(CONFIG.segment_seconds ?? 10);
  return Math.max(30, Math.round(Number.isFinite(segSeconds) ? segSeconds : 10) * 6) * 1000;
}

async function removeRawSegments(segDir: string): Promise<DeleteResult> {
  const acc: DeleteResult = { deleted_files: 0, freed_bytes: 0, failed: [], skipped_files: 0 };
  let names: string[] = [];
  try { names = await fs.promises.readdir(segDir); } catch { return acc; }
  const segments = names.filter(name => HOURLY_FILE_RE.test(name)).sort();
  const newest = segments[segments.length - 1] || '';
  const guard = rawSegmentGuardMs();
  for (const name of segments) {
    const full = path.join(segDir, name);
    let st: fs.Stats;
    try { st = await fs.promises.lstat(full); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (name === newest || Date.now() - st.mtimeMs < guard) {
      acc.skipped_files = (acc.skipped_files || 0) + 1;
      continue;
    }
    try {
      await fs.promises.unlink(full);
      acc.deleted_files += 1;
      acc.freed_bytes += st.size;
    } catch {
      acc.failed.push(name);
    }
  }
  return acc;
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> {
  const method = (req.method || 'GET').toUpperCase();
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]

  // GET /api/auth  当前连接是否启用了访问令牌（前端据此显示退出按钮）
  if (method === 'GET' && pathname === '/api/auth') {
    sendJson(res, 200, ok({
      enabled: !!AUTH_TOKEN,
      session_hours: Math.round(SESSION_TTL_S / 3600),
    }));
    return true;
  }

  // GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, ok({
      status: 'ok',
      probe_available: true,
      recordings_root: getRoot(),
      recorder: {
        enabled: RECORDER !== null,
        poll_interval_s: RECORDER ? RECORDER.pollIntervalS : null,
        segment_seconds: RECORDER ? RECORDER.segmentSeconds : null,
        rooms: RECORDER ? RECORDER.statusMap() : {},
      },
    }));
    return true;
  }

  // GET /api/rooms
  if (method === 'GET' && pathname === '/api/rooms') {
    const items = await Promise.all(rooms().map(r => probeRoom(r as Record<string, unknown>)));
    sendJson(res, 200, ok(items));
    return true;
  }

  // POST /api/rooms  添加监控房间（真实探测校验）
  if (method === 'POST' && pathname === '/api/rooms') {
    if (!isJsonRequest(req)) {
      sendJson(res, 415, bad('Content-Type 必须是 application/json', 415));
      return true;
    }
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(await readBody(req) || '{}'); } catch { body = {}; }
    const raw = String(body.rid || '').trim();
    const m = /(\d{5,})/.exec(raw);   // 兼容粘贴 https://live.douyin.com/<rid>
    const rid = m ? m[1] : '';
    if (!rid) { sendJson(res, 200, bad('请输入抖音直播间房间号，或直接粘贴直播页链接')); return true; }
    if (rooms().length >= MAX_ROOMS) {
      sendJson(res, 200, bad('监控房间已达上限 ' + MAX_ROOMS + ' 个（房间过多会互相拖慢探测并占用更多带宽），请先移除不用的房间'));
      return true;
    }
    if (rooms().some(r => String(r.rid) === rid && String(r.platform || 'douyin') === 'douyin')) {
      sendJson(res, 200, bad('房间 ' + rid + ' 已经在监控列表里了'));
      return true;
    }
    const room: RoomCfg = { rid, platform: 'douyin', alias: String(body.alias || '').trim() };
    const snap = await probeRoom(room as unknown as Record<string, unknown>, true);
    if (snap['status'] === 'UNKNOWN') {
      sendJson(res, 200, bad('无法访问该直播间（' + (String(snap['note'] || '房间号无效或未开播')) + '），只能添加真实存在的抖音直播间'));
      return true;
    }
    if (!room.alias) room.alias = String(snap['anchor_name'] || snap['title'] || rid);
    if (!Array.isArray(CONFIG.rooms)) CONFIG.rooms = [];
    CONFIG.rooms.push(room);
    saveConfig();
    sendJson(res, 200, ok(snap));
    return true;
  }

  // DELETE /api/rooms/{rid}
  if (method === 'DELETE' && parts[0] === 'api' && parts[1] === 'rooms' && parts.length === 3) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const before = rooms().length;
    const hint = platformHint(req);
    const removedPlatform = rooms().find(r => String(r.rid) === rid
      && (!hint || String(r.platform || 'douyin').toLowerCase() === hint))?.platform;
    CONFIG.rooms = rooms().filter(r => !(String(r.rid) === rid
      && (!hint || String(r.platform || 'douyin').toLowerCase() === hint)));
    if (rooms().length === before) { sendJson(res, 200, bad('该房间不在监控列表中', 404)); return true; }
    saveConfig();
    if (RECORDER !== null) {
      // 只停被移除的这一条（同号可能还有别的平台在监控列表里）
      try { await RECORDER.stopRoomOf(String(removedPlatform || 'douyin'), rid); } catch { /* ignore */ }
    }
    sendJson(res, 200, ok({ rid }));
    return true;
  }

  // GET /api/discover
  if (method === 'GET' && pathname === '/api/discover') {
    // 键为 platform/rid：同号跨平台是两个不同的直播间
    const found = new Map<string, Record<string, unknown>>();
    for (const r of rooms()) {
      found.set(roomKey(r.platform, r.rid), {
        rid: String(r.rid), platform: r.platform || 'douyin', alias: r.alias || '',
        has_recordings: false, last_segment_ts: null,
      });
    }
    try {
      const rootDir = getRoot();
      if (fs.existsSync(rootDir)) {
        for (const plat of fs.readdirSync(rootDir)) {
          const platDir = path.join(rootDir, plat);
          try { if (!fs.statSync(platDir).isDirectory()) continue; } catch { continue; }
          for (const ridDirName of fs.readdirSync(platDir)) {
            if (ridDirName.startsWith('.')) continue;
            const ridDir = path.join(platDir, ridDirName);
            try { if (!fs.statSync(ridDir).isDirectory()) continue; } catch { continue; }
            const topMp4s = fs.readdirSync(ridDir).filter(n => n.endsWith('.mp4')).sort();
            let mp4s = topMp4s;
            let lastFile = topMp4s.length ? path.join(ridDir, topMp4s[topMp4s.length - 1]) : '';
            if (!mp4s.length) {
              // 顶层已归档到 parts/ 时，整时合并文件也算录制记录
              try {
                const hlDir = path.join(ridDir, 'hourly');
                const hl = fs.readdirSync(hlDir).filter(n => n.endsWith('.mp4')).sort();
                if (hl.length) { mp4s = hl; lastFile = path.join(hlDir, hl[hl.length - 1]); }
              } catch { /* ignore */ }
            }
            if (!mp4s.length) continue;
            // 只补充监控列表内房间的录像元数据；已移除的房间不再回填面板
            const dirKey = roomKey(plat, ridDirName);
            const item = found.get(dirKey);
            if (!item) continue;
            item['has_recordings'] = true;
            try {
              if (lastFile) item['last_segment_ts'] = Math.round(fs.statSync(lastFile).mtimeMs);
            } catch { /* ignore */ }
            found.set(dirKey, item);
          }
        }
      }
    } catch { /* ignore */ }
    const items = await Promise.all([...found.values()].map(async info => {
      try {
        const snap = await probeRoom({ rid: info['rid'], platform: info['platform'] });
        return { ...snap, ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== null && v !== '')) };
      } catch {
        return { ...info };
      }
    }));
    items.sort((a, b) => {
      const aBad = a['status'] !== 'RECORDING' && a['status'] !== 'LIVE';
      const bBad = b['status'] !== 'RECORDING' && b['status'] !== 'LIVE';
      if (aBad !== bBad) return aBad ? 1 : -1;
      return (Number(b['last_segment_ts'] || 0) - Number(a['last_segment_ts'] || 0));
    });
    sendJson(res, 200, ok(items));
    return true;
  }

  // GET /api/rooms/{rid}/timeline
  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'timeline' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const u = new URL(req.url || '/', 'http://x');
    const date = u.searchParams.get('date');
    sendJson(res, 200, ok(buildTimeline(rid, date, platformHint(req))));
    return true;
  }

  // GET /api/rooms/{rid}/files  录制片段清单（跨日期全量，服务端分页）
  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'files' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const u = new URL(req.url || '/', 'http://x');
    const page = Math.max(1, Math.floor(Number(u.searchParams.get('page') || 1) || 1));
    const size = Math.min(200, Math.max(1, Math.floor(Number(u.searchParams.get('size') || 20) || 20)));
    const kind = String(u.searchParams.get('kind') || 'all');
    const segDir = roomDirOf(rid, platformHint(req));
    if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const parseStart = (name: string): number | null => {
      const m = /^(\d{8})-(\d{6})/.exec(name);
      if (!m) return null;
      const dt = new Date(Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
        Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
      return Number.isNaN(dt.getTime()) ? null : dt.getTime();
    };
    type FileRow = { file: string; name: string; url: string; start: number | null; duration_s: number | null; size: number; hourly: boolean };
    const rows: FileRow[] = [];
    let top: string[] = [];
    let hour: string[] = [];
    try { top = fs.readdirSync(segDir).filter(n => n.endsWith('.mp4')).sort(); } catch { top = []; }
    try { hour = fs.readdirSync(path.join(segDir, 'hourly')).filter(n => n.endsWith('.mp4')).sort(); } catch { hour = []; }
    for (const name of top) {
      try {
        rows.push({ file: name, name, url: '/api/recordings/' + rid + '/' + name, start: parseStart(name), duration_s: null, size: fs.statSync(path.join(segDir, name)).size, hourly: false });
      } catch { /* ignore */ }
    }
    for (const name of hour) {
      try {
        let start = parseStart(name);
        let dur: number | null = null;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(segDir, 'hourly', name.slice(0, -4) + '.meta.json'), 'utf8'));
          if (meta && typeof meta.start_ms === 'number') start = meta.start_ms;
          if (meta && typeof meta.duration_s === 'number') dur = meta.duration_s;
        } catch { /* ignore */ }
        rows.push({ file: 'hourly/' + name, name, url: '/api/recordings/' + rid + '/hourly/' + name, start, duration_s: dur, size: fs.statSync(path.join(segDir, 'hourly', name)).size, hourly: true });
      } catch { /* ignore */ }
    }
    const list = rows.filter(r => kind === 'hourly' ? r.hourly : kind === 'segment' ? !r.hourly : true);
    list.sort((a, b) => (b.start || 0) - (a.start || 0));   // 最新在前
    for (let i = 0; i < list.length; i++) {                 // 分段时长估算：取相邻更近一段的间隔（封顶 60s）
      const r = list[i];
      if (r.hourly || r.duration_s !== null || r.start === null) continue;
      for (let j = i - 1; j >= 0 && i - j <= 3; j--) {
        const p = list[j];
        if (!p.hourly && p.start !== null && p.start > r.start) {
          const d = Math.round((p.start - r.start) / 1000);
          if (d > 0 && d <= 60) r.duration_s = d;
          break;
        }
      }
      if (r.duration_s === null) r.duration_s = 10;
    }
    const summaryOf = (hourly: boolean) => {
      const part = rows.filter(r => r.hourly === hourly);
      return { count: part.length, bytes: part.reduce((acc, r) => acc + (r.size || 0), 0) };
    };
    const summary = { hourly: summaryOf(true), segment: summaryOf(false) };
    const totalSize = list.reduce((acc, r) => acc + (r.size || 0), 0);
    sendJson(res, 200, ok({
      total: list.length, page, size,
      rows: list.slice((page - 1) * size, page * size),
      total_size: totalSize, summary,
    }));
    return true;
  }

  // DELETE /api/rooms/{rid}/files  硬删除已合并录像（可单个或全部）
  if (method === 'DELETE' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'files' && parts.length === 4) {
    if (!isJsonRequest(req)) { sendJson(res, 415, bad('Content-Type 必须是 application/json', 415)); return true; }
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const segDir = roomDirOf(rid, platformHint(req));
    if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await readBody(req) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(res, 400, bad('请求体必须是 JSON 对象', 400));
      return true;
    }
    const all = body.all === true;
    const raw = body.raw === true;
    const file = String(body.file || '').trim();
    try {
      let result: DeleteResult;
      if (all) {
        result = await removeAllHourlyRecordings(segDir);
      } else if (raw) {
        result = await removeRawSegments(segDir);
      } else {
        if (!/^hourly\/[^/]+$/.test(file)) {
          sendJson(res, 400, bad('只能删除已合并的 hourly 录像', 400));
          return true;
        }
        result = await removeHourlyRecording(segDir, file.slice('hourly/'.length));
      }
      console.log('* [' + (platformHint(req) || 'douyin') + '/' + rid + '] 硬删除 ' + (all ? '全部整合录像' : raw ? '未合并原始分段' : file)
        + '：删除 ' + result.deleted_files + ' 个文件，释放 '
        + (result.freed_bytes / 1048576).toFixed(1) + ' MB'
        + (result.skipped_files ? '（保留录制中 ' + result.skipped_files + ' 个）' : '')
        + (result.failed.length ? '（失败 ' + result.failed.length + ' 个）' : ''));
      sendJson(res, 200, ok(result));
    } catch (e) {
      const status = (e as { status?: number }).status || 500;
      sendJson(res, status, bad(e instanceof Error ? e.message : '删除失败', status));
    }
    return true;
  }

  // GET /api/rooms/{rid}/snapshot
  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'snapshot' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    await handleSnapshot(req, res, rid);
    return true;
  }

  // GET /api/rooms/{rid}/latest
  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'latest' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const segDir = roomDirOf(rid, platformHint(req));
    if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    let segs: string[] = [];
    try { segs = fs.readdirSync(segDir).filter(n => n.endsWith('.mp4')).sort(); } catch { segs = []; }
    if (!segs.length) { sendJson(res, 404, bad('暂无录制', 404)); return true; }
    let pick = segs[segs.length - 1];
    try { // 优先选已写完的段（mtime 早于 2s）
      if (Date.now() - fs.statSync(path.join(segDir, pick)).mtimeMs < 2000 && segs.length > 1) {
        pick = segs[segs.length - 2];
      }
    } catch { /* ignore */ }
    let startMs: number | null = null;
    const m = /^(\d{8})-(\d{6})/.exec(pick);
    if (m) {
      const dt = new Date(
        Number(m[1].slice(0, 4)), Number(m[1].slice(4, 6)) - 1, Number(m[1].slice(6, 8)),
        Number(m[2].slice(0, 2)), Number(m[2].slice(2, 4)), Number(m[2].slice(4, 6)));
      if (!Number.isNaN(dt.getTime())) startMs = dt.getTime();
    }
    sendJson(res, 200, ok({ file: pick, start_ms: startMs }));
    return true;
  }

  // GET/HEAD /api/rooms/{rid}/hls-init  fMP4 初始化段（EXT-X-MAP）
  if ((method === 'GET' || method === 'HEAD')
    && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'hls-init' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const segDir = roomDirOf(rid, platformHint(req));
    if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const initPath = path.join(segDir, HLS_INIT_NAME);
    let valid = false;
    try { valid = fs.statSync(initPath).size > 0; } catch { /* generate below */ }
    if (!valid) {
      let names: string[] = [];
      try { names = fs.readdirSync(segDir).filter(n => /^\d{8}-\d{6}\.mp4$/.test(n)).sort(); } catch { /* ignore */ }
      const latest = names[names.length - 1];
      if (!latest || !ensureHlsInit(segDir, latest)) {
        sendJson(res, 404, bad('暂无初始化段', 404));
        return true;
      }
    }
    sendFile(req, res, initPath, 'video/mp4');
    return true;
  }

  // GET /api/rooms/{rid}/live.m3u8
  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'live.m3u8' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const segDir = roomDirOf(rid, platformHint(req));
    if (!segDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const done: string[] = [];
    try {
      for (const name of fs.readdirSync(segDir)) {
        if (!name.endsWith('.mp4')) continue;
        try {
          if (Date.now() - fs.statSync(path.join(segDir, name)).mtimeMs >= 2000) done.push(name);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    done.sort();
    if (!done.length) { sendJson(res, 404, bad('暂无可播放的直播流', 404)); return true; }
    const window = done.slice(-6);
    const nominalSegS = Math.max(1, Math.round(Number(CONFIG.segment_seconds ?? 10)));
    const segments = buildHlsSegments(segDir, window, nominalSegS);
    if (!segments.length) { sendJson(res, 404, bad('暂无可播放的直播流', 404)); return true; }
    const seq = hlsSequenceFor(rid, segments, nominalSegS);
    const hasInit = ensureHlsInit(segDir, segments[segments.length - 1].name) !== null;
    const targetS = Math.max(1, Math.ceil(Math.max(...segments.map(segment => segment.durationS))));
    const lines = [
      '#EXTM3U', '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:' + targetS,
      '#EXT-X-MEDIA-SEQUENCE:' + seq,
    ];
    if (hasInit) lines.push('#EXT-X-MAP:URI="/api/rooms/' + rid + '/hls-init"');
    for (const segment of segments) {
      lines.push('#EXTINF:' + segment.durationS.toFixed(3) + ',');
      lines.push('/api/recordings/' + rid + '/' + segment.name);
    }
    const body = lines.join('\n') + '\n';
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return true;
  }

  // GET/POST /api/settings
  if (pathname === '/api/settings' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      sendJson(res, 200, ok(settingsSnapshot()));
      return true;
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, bad('Content-Type 必须是 application/json', 415));
      return true;
    }
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await readBody(req) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(res, 200, bad('请求体必须是 JSON 对象'));
      return true;
    }

    // 先完成全部校验，再统一落盘，避免“路径已改、粒度校验失败”的半更新状态
    const currentMerge = Math.max(1, Math.round(Number(CONFIG.merge_minutes ?? MERGE_MINUTES_DEFAULT)));
    let mergeMinutes = currentMerge;
    let mergeChanged = false;
    if (body.merge_minutes != null) {
      const mm = Math.round(Number(body.merge_minutes));
      if (!Number.isFinite(mm) || mm < 1 || mm > 1440) {
        sendJson(res, 200, bad('整合区间必须是 1~1440 的分钟数'));
        return true;
      }
      mergeMinutes = mm;
      mergeChanged = mm !== currentMerge;
    }

    const currentRetention = Math.max(0, Math.floor(Number(CONFIG.retention_days ?? 0) || 0));
    let retentionDays = currentRetention;
    let retentionChanged = false;
    if (body.retention_days != null) {
      const days = Math.round(Number(body.retention_days));
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        sendJson(res, 200, bad('录制保留天数必须是 0~3650（0 表示不清理）'));
        return true;
      }
      retentionDays = days;
      retentionChanged = days !== currentRetention;
    }

    const currentMinFree = Math.max(0, Math.round(Number(CONFIG.min_free_gb ?? 0) * 10) / 10 || 0);
    let minFreeGb = currentMinFree;
    let minFreeChanged = false;
    if (body.min_free_gb != null) {
      const gb = Math.round(Number(body.min_free_gb) * 10) / 10;
      if (!Number.isFinite(gb) || gb < 0 || gb > 100000) {
        sendJson(res, 200, bad('最低剩余空间必须是 0~100000 GB（0 表示不限制）'));
        return true;
      }
      minFreeGb = gb;
      minFreeChanged = gb !== currentMinFree;
    }

    const rootProvided = Object.prototype.hasOwnProperty.call(body, 'recordings_root');
    const rawRoot = rootProvided ? String(body.recordings_root ?? '').trim().replace(/^"|"$/g, '') : '';
    let rootCfgChanged = false;
    let rootEffectiveChanged = false;
    let nextRoot = getRoot();
    if (rootProvided) {
      // 留空 = 删除 rooms.json 中的 recordings_root；默认值不能再从 CONFIG 读取，
      // 否则“恢复默认”会解析回当前配置路径，导致配置永远清不掉。
      nextRoot = rawRoot ? path.resolve(rawRoot) : resetRoot();
      if (rawRoot) {
        if (!path.isAbsolute(rawRoot)) {
          sendJson(res, 200, bad('请填写以盘符或根目录开头的绝对路径，例如 D:\\recordings'));
          return true;
        }
        try {
          fs.mkdirSync(rawRoot, { recursive: true });
        } catch (e) {
          sendJson(res, 200, bad('路径无法创建：' + (e instanceof Error ? e.message : String(e))));
          return true;
        }
      }
      const prevCfg = CONFIG.recordings_root ? path.resolve(String(CONFIG.recordings_root)) : null;
      const nextCfg = rawRoot ? path.resolve(rawRoot) : null;
      rootCfgChanged = prevCfg !== nextCfg;
      rootEffectiveChanged = !samePath(nextRoot, getRoot());
    }

    // 切换录制目录前先拿到目标目录的实例锁；拿不到就不保存配置，避免两个进程写同一目录
    let pendingRootLock: LockHandle | null = null;
    if (rootEffectiveChanged && (!rootLock || !samePath(nextRoot, rootLockRoot))) {
      const acquired = acquireRootLockFor(nextRoot);
      if (!acquired.handle) {
        sendJson(res, 200, bad(acquired.error));
        return true;
      }
      pendingRootLock = acquired.handle;
    }

    const prevRootCfg = CONFIG.recordings_root;
    const prevMerge = CONFIG.merge_minutes;
    const prevRetention = CONFIG.retention_days;
    const prevMinFree = CONFIG.min_free_gb;
    if (rootCfgChanged) {
      if (rawRoot) CONFIG.recordings_root = rawRoot;
      else delete CONFIG.recordings_root;
    }
    if (mergeChanged) CONFIG.merge_minutes = mergeMinutes;
    if (retentionChanged) CONFIG.retention_days = retentionDays;
    if (minFreeChanged) CONFIG.min_free_gb = minFreeGb;
    if (rootCfgChanged || mergeChanged || retentionChanged || minFreeChanged) {
      try {
        saveConfig();
      } catch (e) {
        CONFIG.recordings_root = prevRootCfg;
        CONFIG.merge_minutes = prevMerge;
        CONFIG.retention_days = prevRetention;
        CONFIG.min_free_gb = prevMinFree;
        if (pendingRootLock) pendingRootLock.release();
        sendJson(res, 200, bad('配置保存失败：' + (e instanceof Error ? e.message : String(e))));
        return true;
      }
    }

    // 合并粒度由录制器动态读取，无需重启；只有实际生效路径变化才切换录制器和目录锁
    if (rootEffectiveChanged) {
      setRoot(nextRoot);
      if (pendingRootLock) {
        const previous = rootLock;
        rootLock = pendingRootLock;
        rootLockRoot = path.resolve(nextRoot);
        if (previous) previous.release();
      }
      restartRecorderInBackground();
    }
    sendJson(res, 200, ok(settingsSnapshot()));
    return true;
  }

  // GET/POST /api/rooms/{rid}/clip
  if (parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'clip' && parts.length === 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const u = new URL(req.url || '/', 'http://x');
    sendJson(res, 200, ok({ rid, at: Number(u.searchParams.get('at') || 0), saved: false }));
    return true;
  }

  // GET/HEAD /api/recordings/{rid}/{file...}（顶层 mp4 或 hourly/ 下的 mp4）
  if ((method === 'GET' || method === 'HEAD') && parts[0] === 'api' && parts[1] === 'recordings' && parts.length >= 4) {
    const rid = decodeSafeParam(parts[2]);
    if (!rid) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    let relParts: string[];
    try {
      relParts = parts.slice(3).map(p => decodeURIComponent(p));
    } catch {
      sendJson(res, 400, bad('非法文件名', 400));
      return true;
    }
    const rel = safeRecordingRel(relParts);
    if (!rel) { sendJson(res, 400, bad('非法文件名', 400)); return true; }
    const baseDir = roomDirOf(rid, platformHint(req));
    if (!baseDir) { sendJson(res, 400, bad('非法房间号', 400)); return true; }
    const target = resolveRecordingFile(baseDir, rel);
    if (!target) { sendJson(res, 404, bad('分段不存在', 404)); return true; }
    sendFile(req, res, target, 'video/mp4');
    return true;
  }

  return false;
}

// ---------- 主处理器 ----------
async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  // 默认同源使用；只有显式配置的 Origin 才放行跨域请求
  const origin = req.headers.origin ? String(req.headers.origin) : '';
  if (origin && CORS_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, Authorization');
  }
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
  if (REQUIRE_HTTPS && !isHttpsRequest(req)) {
    sendJson(res, 426, bad('必须使用 HTTPS 访问', 426));
    return;
  }
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  let pathname = '/';
  try { pathname = new URL(req.url || '/', 'http://x').pathname; } catch { /* keep default */ }

  try {
    // 写操作拒绝未授权来源；无 Origin 的命令行/监控客户端仍可携带令牌调用
    // 例外：/api/login 本身以访问令牌为凭证（令牌错误会被拒绝），不再做来源比对，
    // 避免个别网络环境（代理/TUN 改写 Origin）导致局域网用户无法登录
    if (UNSAFE_METHODS.has(method) && origin && pathname !== '/api/login'
      && !ALLOW_ANY_ORIGIN
      && !CORS_ORIGINS.has(origin) && !isSameOrigin(req, origin)) {
      sendJson(res, 403, bad('请求来源不被允许', 403));
      return;
    }
    // 未启用令牌时只接受本机直连；反代转发到 loopback 或外部 Host 一律拒绝
    if (!AUTH_TOKEN && (isProxiedRequest(req) || !isLoopbackHost(hostnameOf(requestHost(req))))) {
      sendJson(res, 403, bad('检测到反向代理或非本机访问：必须设置 LIVE_MONITOR_TOKEN 后再启动', 403));
      return;
    }
    // 登录/退出接口本身不需要鉴权
    if (pathname === '/api/login') {
      if (method !== 'POST') {
        sendJson(res, 405, bad('请使用 POST 登录', 405));
        return;
      }
      await handleLogin(req, res);
      return;
    }
    if (pathname === '/api/logout') {
      if (method !== 'POST') {
        sendJson(res, 405, bad('请使用 POST 退出登录', 405));
        return;
      }
      handleLogout(req, res);
      return;
    }
    if (AUTH_TOKEN) {
      const auth = requestAuth(req);
      if (!auth) {
        denyUnauthorized(req, res, pathname);
        return;
      }
      const vary = String(res.getHeader('Vary') || '');
      res.setHeader('Vary', vary ? vary + ', Cookie' : 'Cookie');
      // 查询令牌仅用于无 Cookie 的首次页面访问：换取随机会话后跳转并去掉 URL 中的令牌
      if (auth.kind === 'query' && method === 'GET' && !pathname.startsWith('/api/')
        && String(req.headers.accept || '').includes('text/html')) {
        try {
          const u = new URL(req.url || '/', 'http://x');
          u.searchParams.delete('token');
          const sid = createSession();
          res.setHeader('Set-Cookie', [
            sessionCookieHeader(req, sid),
            clearCookieHeader(req, LEGACY_AUTH_COOKIE),
          ]);
          res.writeHead(303, {
            Location: u.pathname + (u.search || ''),
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        } catch { /* 解析失败则按普通请求继续 */ }
      }
    }
    if (pathname.startsWith('/api/')) {
      const handled = await handleApi(req, res, pathname);
      if (!handled) sendJson(res, 404, bad('not found', 404));
      return;
    }
    if (fs.existsSync(WEB_DIST)) {
      serveStatic(req, res, pathname);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('直播监控服务运行中。前端未构建：请先在 web/ 目录 npm run build');
  } catch (e) {
    console.log('* 请求异常: ' + (e instanceof Error ? e.stack : String(e)));
    if (!res.headersSent) sendJson(res, 500, bad('服务器内部错误', 500));
    else res.end();
  }
}

if (!acquireInitialLocks()) process.exit(1);

const server = TLS_OPTIONS
  ? https.createServer(TLS_OPTIONS, (req, res) => {
    handle(req, res).catch(e => {
      console.log('* 处理器异常: ' + (e instanceof Error ? e.stack : String(e)));
      try { if (!res.headersSent) sendJson(res, 500, bad('服务器内部错误', 500)); } catch { /* ignore */ }
    });
  })
  : http.createServer((req, res) => {
    handle(req, res).catch(e => {
      console.log('* 处理器异常: ' + (e instanceof Error ? e.stack : String(e)));
      try { if (!res.headersSent) sendJson(res, 500, bad('服务器内部错误', 500)); } catch { /* ignore */ }
    });
  });

server.once('error', e => {
  console.error('* 服务启动失败：' + (e instanceof Error ? e.message : String(e)));
  releaseInstanceLocks();
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('* 桥接服务 ' + (TLS_OPTIONS ? 'https' : 'http') + '://' + HOST + ':' + PORT + '  （TS/Node 版，爬取模块: 可用）');
  console.log('* 录制目录: ' + getRoot());
  console.log('* 访问令牌: ' + (AUTH_TOKEN ? '已启用（浏览器首次访问显示登录页）' : '未启用（仅限回环访问）'));
  RECORDER = createSupervisor();
  RECORDER.start();
  console.log('* 内置录制器已启动（轮询 ' + (RECORDER ? RECORDER.pollIntervalS : 0) + 's / 分段 ' + (RECORDER ? RECORDER.segmentSeconds : 0) + 's）');
});

async function shutdown(): Promise<void> {
  shuttingDown = true;
  console.log('* 收到退出信号，停止录制器…');
  try { if (RECORDER) await RECORDER.stop(); } catch { /* ignore */ }
  server.close(() => {
    releaseInstanceLocks();
    process.exit(0);
  });
  setTimeout(() => {
    releaseInstanceLocks();
    process.exit(0);
  }, 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', releaseInstanceLocks);

// 引用保持（未直接使用但属公共能力说明）
void APP_DIR; void ROOMS_FILE; void findFfprobe; void PROBE_TIMEOUT_S;
