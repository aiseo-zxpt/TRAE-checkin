#!/usr/bin/env node
/**
 * Trae Work 每日自动签到（单文件 · 2026-11 修复版）
 *
 * 来源：基于 MIT 许可项目 auphaser/trae-work-checkin-plus 的 lib.js + checkin.js 合并精简；
 *       解密与接口路径未改动，仅修行为缺陷。
 *
 * 相对原版的改动（按重要性）：
 *   1. 判定收紧：claim 只有 code=0/success 才算成功；"checked_in:true" 不再单独作为成功依据，
 *      风控拦截（code≠0）会被如实报失败，不再打印"签到成功"。
 *   2. 服务端日期校验：若 status 返回带日期字段且与本地日期不一致，会告警并补发一次 claim 校验，
 *      用来兜住"凌晨跑签到了前一天"导致的整天漏签（--no-reclaim 可关闭）。
 *   3. 重试更完整：除 5xx 外，429/408/425/502/503/504 也重试，并尊重 Retry-After。
 *   4. 不再做"提前刷新"：只在 401 时用 refreshToken 续期一次，避免每次运行都打 ExchangeToken。
 *      注意：本程序只读 storage.json，轮换后的 refreshToken 不会写回；若服务端做一次性轮换，
 *      下次运行只能靠原 token，仍失败时请重新打开 Trae 登录。
 *   5. 设备指纹稳定化：缓存写不进去时，退回"主机名+用户名"派生的确定性指纹，
 *      不再每次运行随机换一台"新设备"。
 *   6. 锁误报修正：非 EEXIST 的异常不再冒充"另一进程在运行"。
 *
 * 用法：
 *   node checkin.js              # 查状态，未签则领取
 *   node checkin.js --json       # 输出结构化 JSON（所有分支都输出 JSON）
 *   node checkin.js --no-reclaim # 关掉"日期不一致时补发 claim"
 *   node checkin.js --home DIR   # 手动指定用户配置目录（默认为自动探测）
 *
 * 登录态来源：只读 <profile>\AppData\Roaming\Trae CN\User\globalStorage\storage.json，
 * 不会启动、也不会修改 Trae。Trae 关着同样可用；token 过期时会用 refreshToken 自动续期一次。
 *
 * 退出码：
 *   0 成功（含今日已签）
 *   1 初始化失败（未找到登录态、解密失败、host 非法等）
 *   2 状态查询失败
 *   3 签到领取失败
 *   4 已有其他签到进程在运行
 *
 * 免责：仅供本人账号的个人自动化，请遵守 TRAE 平台规则。
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

/* ------------------------- 运行时检查 ------------------------- */

if (typeof fetch !== "function" || !globalThis.AbortSignal || typeof AbortSignal.timeout !== "function") {
  console.error("需要 Node.js 18+（当前版本不支持全局 fetch / AbortSignal.timeout）");
  console.error("当前版本: " + process.version);
  console.error("下载: https://nodejs.org/");
  process.exit(1);
}

const JSON_OUT = process.argv.includes("--json");
const NO_RECLAIM = process.argv.includes("--no-reclaim");

const REQUEST_TIMEOUT_MS = 30 * 1000;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 3000;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const LOCK_STALE_MS = 10 * 60 * 1000;

/* ------------------------- 用户目录（可用 --home 覆盖） -------------------------
 * 计划任务以 SYSTEM 身份运行时，os.homedir() 会指向系统账户目录，
 * 必须显式告诉脚本"真正的用户配置目录在哪"，否则找不到 storage.json。
 */
function resolveHomeDir() {
  const i = process.argv.indexOf("--home");
  if (i > -1 && process.argv[i + 1]) {
    const p = path.resolve(process.argv[i + 1]);
    if (fs.existsSync(p)) return p;
  }
  const fromEnv = process.env.TRAE_PROFILE;
  if (fromEnv) {
    const p = path.resolve(fromEnv);
    if (fs.existsSync(p)) return p;
  }
  return os.homedir();
}

let HOME_DIR = resolveHomeDir();
let HOME_OVERRIDDEN = HOME_DIR !== os.homedir();
let DEVICE_CACHE_FILE = path.join(HOME_DIR, ".trae-checkin-device.json");
const LOCK_FILE = path.join(HOME_DIR, ".trae-checkin.lock");

const STATUS_PATH = "/trae/api/v2/ug/checkin_credits/status";
const CLAIM_PATH = "/trae/api/v2/ug/checkin_credits/claim";
const EXCHANGE_PATH = "/cloudide/api/v3/trae/oauth/ExchangeToken";
const TZ = "Asia/Shanghai";

/* ------------------------- 并发锁 ------------------------- */

let lockFd = null;
let lockSkipped = false;

function acquireLock() {
  const openAndWrite = () => {
    lockFd = fs.openSync(LOCK_FILE, "wx");
    fs.writeSync(lockFd, String(process.pid));
    return true;
  };
  try {
    return openAndWrite();
  } catch (e) {
    if (e.code !== "EEXIST") {
      // EACCES / EROFS / tmp 满 等：不是"另一个进程"，直接放弃加锁继续跑
      lockSkipped = true;
      return true;
    }
    try {
      const st = fs.statSync(LOCK_FILE);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        fs.unlinkSync(LOCK_FILE);
        return openAndWrite();
      }
    } catch {
      try {
        return openAndWrite();
      } catch {
        lockSkipped = true;
        return true;
      }
    }
    return false;
  }
}

function releaseLock() {
  if (lockFd == null) return;
  try {
    fs.closeSync(lockFd);
  } catch {}
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {}
  lockFd = null;
}

/* ------------------------- 小工具 ------------------------- */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function localDateString(d = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    const t = new Date(d.getTime() + 8 * 3600 * 1000);
    return t.toISOString().slice(0, 10);
  }
}

function pickMessage(...objs) {
  for (const o of objs) {
    if (!o || typeof o !== "object") continue;
    for (const k of ["message", "msg", "error_msg", "errmsg", "detail"]) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "";
}

function pickDate(o) {
  if (!o || typeof o !== "object") return null;
  for (const k of ["checkin_date", "checked_in_date", "last_checkin_date", "sign_date", "date", "today", "day"]) {
    const v = o[k];
    if (typeof v === "string") {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    }
  }
  return null;
}

// 业务字段可能平铺，也可能包在 data / result 里
function pickPayload(j) {
  if (!j || typeof j !== "object") return {};
  const keys = ["checked_in", "gained_credits", "credits", "credits_gained", "reward", "extra_credits"];
  if (keys.some((k) => j[k] !== undefined)) return j;
  for (const c of [j.data, j.result, j.Result]) {
    if (c && typeof c === "object") return c;
  }
  return j;
}

function isOkCode(c) {
  return c === 0 || c === "0" || c === 200 || c === "200";
}

function pickGained(p) {
  if (!p || typeof p !== "object") return null;
  for (const k of ["gained_credits", "credits_gained", "gainedCredits", "gain", "reward_amount", "reward"]) {
    const v = num(p[k]);
    if (v !== null) return v;
  }
  return null;
}

function looksAlready(cj, p) {
  if (p && p.already_checked_in === true) return true;
  if (cj && cj.already_checked_in === true) return true;
  const msg = pickMessage(p, cj);
  if (/已签|已经签到|重复签到|今日已领|duplicate|already\s*(has\s*been|been)?\s*(checked|signed|claimed)/i.test(msg)) return true;
  return false;
}

/* ------------------------- 登录态定位与解密 ------------------------- */

function storageCandidates() {
  const home = HOME_DIR;
  const roots = [];
  if (process.platform === "darwin") roots.push(path.join(home, "Library", "Application Support"));
  if (process.platform === "win32") {
    let appData = process.env.APPDATA;
    if (HOME_OVERRIDDEN || !appData) appData = path.join(home, "AppData", "Roaming");
    roots.push(appData);
  }
  if (process.platform === "linux") {
    roots.push(HOME_OVERRIDDEN ? path.join(home, ".config") : process.env.XDG_CONFIG_HOME || path.join(home, ".config"));
  }
  const names = ["Trae CN", "TRAE SOLO CN", "Trae", "TRAE SOLO", "trae", "trae-cn", "trae-solo"];
  const out = [];
  for (const root of roots) for (const n of names) out.push(path.join(root, n, "User", "globalStorage", "storage.json"));
  return out;
}

let _candidateCache = null;

// 多客户端并存时按修改时间取最新的登录态，避免读到旧客户端的过期令牌
function candidateOrder() {
  if (_candidateCache) return _candidateCache;
  _candidateCache = storageCandidates()
    .map((p) => {
      let mtime = 0;
      try {
        mtime = fs.statSync(p).mtimeMs;
      } catch {}
      return { path: p, mtime };
    })
    .filter((x) => x.mtime > 0)
    .sort((a, b) => b.mtime - a.mtime)
    .map((x) => x.path);
  return _candidateCache;
}

const SALT_A = Uint8Array.from([82,9,106,213,48,54,165,56,191,64,163,158,129,243,215,251,124,227,57,130,155,47,255,135,52,142,67,68,196,222,233,203,84,123,148,50,166,194,35,61,238,76,149,11,66,250,195,78,8,46,161,102,40,217,36,178,118,91,162,73,109,139,209,37]);
const SALT_B = Uint8Array.from([31,221,168,51,136,7,199,49,177,18,16,89,39,128,236,95,96,81,127,169,25,181,74,13,45,229,122,159,147,201,156,239,160,224,59,77,174,42,245,176,200,235,187,60,131,83,153,97,23,43,4,126,186,119,214,38,225,105,20,99,85,33,12,125]);

function xor(a, b, n) {
  const r = new Uint8Array(n);
  for (let i = 0; i < n; i++) r[i] = a[i] ^ b[i];
  return r;
}

let _saltCache = null;
function getSalt() {
  if (!_saltCache) _saltCache = Buffer.from(xor(SALT_A, SALT_B, 64));
  return _saltCache;
}

function decryptAuthValue(b64) {
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 38 + 16 || (buf.length - 38) % 16 !== 0) {
    throw new Error("登录态密文长度异常（base64 解码后长度不合法）");
  }
  const hd = buf.subarray(0, 6);
  const rb = buf.subarray(6, 38);
  const enc = buf.subarray(38);
  if (!(hd[0] === 0x74 && hd[1] === 0x63 && hd[2] === 0x05 && hd[3] === 0x10 && hd[4] === 0 && hd[5] === 0)) {
    throw new Error("未知的登录态加密格式（header 不匹配）");
  }
  const salt = getSalt();
  const inner = crypto.createHash("sha512").update(rb).digest();
  const finalHash = crypto.createHash("sha512").update(Buffer.concat([inner, salt])).digest();
  const dc = crypto.createDecipheriv("aes-128-cbc", finalHash.subarray(0, 16), finalHash.subarray(16, 32));
  const plain = Buffer.concat([dc.update(enc), dc.final()]);
  const stored = plain.subarray(0, 64);
  const payload = plain.subarray(64);
  const computed = crypto.createHash("sha512").update(payload).digest();
  if (!stored.equals(computed)) throw new Error("解密校验失败（SHA-512 不符）");
  return JSON.parse(payload.toString("utf8"));
}

// 以 SYSTEM / 其他账户运行时，当前用户的目录里没有登录态。
// 扫描 C:\Users\* 下所有 Trae 配置，挑最近修改的那个（多账户机器上最可靠）。
function scanWindowsProfiles(seen) {
  const out = [];
  if (process.platform !== "win32") return out;
  const names = ["Trae CN", "TRAE SOLO CN", "Trae", "TRAE SOLO", "trae", "trae-cn", "trae-solo"];
  let users = [];
  try {
    users = fs.readdirSync("C:\\Users");
  } catch {
    return out;
  }
  for (const u of users) {
    if (["Public", "Default", "Default User", "All Users"].includes(u)) continue;
    for (const n of names) {
      const p = path.join("C:\\Users", u, "AppData", "Roaming", n, "User", "globalStorage", "storage.json");
      if (seen.has(p)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(p).mtimeMs;
      } catch {
        continue;
      }
      seen.add(p);
      out.push({ path: p, mtime });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).map((x) => x.path);
}

function loadAuth() {
  const errors = [];
  const seen = new Set(candidateOrder());
  const paths = candidateOrder().slice().concat(scanWindowsProfiles(seen));
  for (const p of paths) {
    try {
      const storage = JSON.parse(fs.readFileSync(p, "utf8"));
      const enc = storage["iCubeAuthInfo://icube.cloudide"];
      if (!enc) continue;

      const encStr = String(enc).trim();
      let auth;
      if (encStr.startsWith("{")) {
        try {
          auth = JSON.parse(encStr);
        } catch {
          throw new Error("明文登录态 JSON 解析失败");
        }
      } else {
        auth = decryptAuthValue(encStr);
      }

      if (!auth || typeof auth !== "object") throw new Error("登录态为空");
      if (!auth.token || !auth.userId) throw new Error("登录态缺少 token 或 userId");
      if (auth.host && typeof auth.host !== "string") throw new Error("登录态 host 字段非法");

      auth.__file = p;
      // 从 C:\Users\X\AppData\Roaming\... 反推真实 profile 根目录
      const marker = path.sep + "AppData" + path.sep;
      const cut = p.indexOf(marker);
      if (cut > 0) {
        HOME_DIR = p.slice(0, cut);
        HOME_OVERRIDDEN = HOME_DIR !== os.homedir();
        DEVICE_CACHE_FILE = path.join(HOME_DIR, ".trae-checkin-device.json");
      }
      return auth;
    } catch (e) {
      errors.push(`${p}: ${e.message}`);
    }
  }
  const detail = errors.length ? "\n已尝试:\n" + errors.join("\n") : "";
  throw new Error(
    "未找到 Trae 本地登录态（storage.json）。请确认已安装并登录 Trae/TraeWork 桌面端" +
      (process.platform === "win32" ? "（已扫描本机所有用户目录 C:\\Users\\*）" : "") +
      "。" +
      detail
  );
}

/* ------------------------- 设备指纹 ------------------------- */

function randomId() {
  return crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("hex").substring(0, 32);
}

// 缓存写不进去时的确定性兜底：同一台机器每次得到同一个值
function stableId() {
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {}
  return crypto.createHash("sha256").update(`trae-checkin|${os.hostname()}|${user}`).digest("hex").substring(0, 32);
}

function readDeviceIds(filePath) {
  const out = {};
  try {
    const s = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const machineId = s["telemetry.machineId"];
    if (typeof machineId === "string" && machineId) out.machineId = machineId;

    for (const k of Object.keys(s)) {
      const m = /^iCubeAuthInfo:\/\/icube-dc:(\d+)$/.exec(k);
      if (m && m[1]) {
        out.deviceId = m[1];
        break;
      }
    }

    if (!out.deviceId) {
      const dcVal = s["iCubeAuthInfo://icube-dc"];
      if (typeof dcVal === "string") {
        try {
          const j = JSON.parse(dcVal);
          if (j.deviceId) out.deviceId = String(j.deviceId);
          else if (j.device_id) out.deviceId = String(j.device_id);
        } catch {
          const m2 = /(\d{6,})/.exec(dcVal);
          if (m2) out.deviceId = m2[1];
        }
      }
    }
  } catch {
    // 读不到就返回空对象
  }
  return out;
}

function readClientVersion(filePath) {
  try {
    const s = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const v = s["iCubeLastVersion"];
    if (typeof v === "string" && v.trim()) {
      const ver = v.trim();
      return { ideVersion: ver, ideVersionCode: ver.replace(/\./g, "") || ver };
    }
  } catch {}
  return null;
}

function loadOrCreateDeviceIds(readIds, warnings) {
  if (readIds.deviceId && readIds.machineId) return readIds;

  let cached = {};
  try {
    cached = JSON.parse(fs.readFileSync(DEVICE_CACHE_FILE, "utf8")) || {};
  } catch {}

  const fallback = stableId();
  const merged = {
    deviceId: readIds.deviceId || cached.deviceId || fallback,
    machineId: readIds.machineId || cached.machineId || fallback,
  };

  const missing = !merged.deviceId || !merged.machineId;
  if (missing) return merged;

  const changed = merged.deviceId !== cached.deviceId || merged.machineId !== cached.machineId;
  if (changed) {
    try {
      fs.writeFileSync(DEVICE_CACHE_FILE, JSON.stringify(merged), { mode: 0o600 });
    } catch {
      if (warnings) warnings.push("设备指纹无法写入缓存，已退回基于主机名的稳定值（不会再随机变化）");
    }
  }
  return merged;
}

function detectOs() {
  const platform = process.platform;
  const release = os.release();
  let deviceType = "unknown";
  let osVersion = platform;
  if (platform === "darwin") {
    deviceType = "mac";
    osVersion = `Darwin ${release}`;
  } else if (platform === "win32") {
    deviceType = "windows";
    osVersion = `Windows ${release}`;
  } else if (platform === "linux") {
    deviceType = "linux";
    osVersion = `Linux ${release}`;
  }
  return { deviceType, osVersion };
}

function buildHeaders(token, uid, fp) {
  const osInfo = detectOs();
  return {
    Authorization: `Cloud-IDE-JWT ${token}`,
    "X-Cloudide-Token": token,
    "x-uid": String(uid),
    "x-app-id": "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
    "x-device-id": fp.deviceId,
    "x-machine-id": fp.machineId,
    "x-request-id": crypto.randomUUID(),
    "x-ide-version": fp.ideVersion || "3.3.67",
    "x-ide-version-code": fp.ideVersionCode || "20260401",
    "x-device-type": osInfo.deviceType,
    "x-os-version": osInfo.osVersion,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/* ------------------------- 网络 ------------------------- */

async function fetchWithTimeout(url, opts = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
}

async function postWithRetry(url, body, headerFactory, retries = MAX_RETRIES) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await fetchWithTimeout(url, {
        method: "POST",
        headers: headerFactory(),
        body: JSON.stringify(body),
      });
      if (RETRYABLE_STATUS.has(resp.status) && i < retries) {
        const ra = Number(resp.headers.get("retry-after"));
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30000) : RETRY_BASE_DELAY_MS * (i + 1);
        lastErr = new Error(`HTTP ${resp.status}`);
        await sleep(wait);
        continue;
      }
      let json = {};
      try {
        json = await resp.json();
      } catch {}
      return { status: resp.status, json };
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(RETRY_BASE_DELAY_MS * (i + 1));
    }
  }
  throw lastErr || new Error("请求失败");
}

function validateHost(host) {
  if (typeof host !== "string" || !/^https?:\/\//i.test(host)) {
    throw new Error("服务端地址必须为 http(s):// 开头: " + host);
  }
  let u;
  try {
    u = new URL(host);
  } catch {
    throw new Error("非法服务端地址: " + host);
  }
  if (u.protocol === "http:" && !["localhost", "127.0.0.1", "::1"].includes(u.hostname)) {
    throw new Error("非本地服务端地址必须使用 HTTPS: " + host);
  }
  return host;
}

/* ------------------------- 客户端 ------------------------- */

async function createClient() {
  const auth = loadAuth();
  const host = validateHost(auth.host || "https://api.trae.cn");
  const uid = String(auth.userId || "");

  const warnings = [];
  const readIds = readDeviceIds(auth.__file);
  const fingerprint = loadOrCreateDeviceIds(readIds, warnings);
  const ver = readClientVersion(auth.__file);

  if (!readIds.deviceId || !readIds.machineId) {
    warnings.push("未从客户端 storage 读到完整设备指纹，已使用本机稳定值");
  }
  if (!ver) warnings.push("未读到客户端版本，将使用默认 x-ide-version（客户端升级后可能失效）");

  let token = auth.token;
  let refreshing = null;
  let refreshed = false;

  async function refresh() {
    if (!auth.refreshToken) return false;
    if (refreshing) return refreshing;
    if (refreshed) return false;

    refreshing = (async () => {
      try {
        const r = await fetchWithTimeout(`${host}${EXCHANGE_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ClientID: "ono9krqynydwx5",
            RefreshToken: auth.refreshToken,
            ClientSecret: "-",
            UserID: uid,
          }),
        });
        if (!r.ok) return false;
        let j;
        try {
          j = await r.json();
        } catch {
          return false;
        }
        const res = j && (j.Result || j.result);
        const newToken = res && (res.Token || res.token);
        if (newToken) {
          token = newToken;
          refreshed = true;
          const newRt = res.RefreshToken || res.refreshToken;
          if (newRt && newRt !== auth.refreshToken) {
            warnings.push("服务端下发了新的 refreshToken，但本程序不写回 storage.json；若服务端做一次性轮换，后续运行需重新打开 Trae 登录");
          }
          return true;
        }
        return false;
      } catch {
        return false;
      }
    })();

    try {
      return await refreshing;
    } finally {
      refreshing = null;
    }
  }

  async function post(p, body) {
    const url = `${host}${p}`;
    const doFetch = () => postWithRetry(url, body, () => buildHeaders(token, uid, { ...fingerprint, ...ver }));

    let resp = await doFetch();
    if (resp.status === 401) {
      const ok = await refresh();
      if (!ok) {
        throw new Error("登录态已失效（401，且 refreshToken 续期失败），请重新打开 Trae 完成登录后再运行");
      }
      resp = await doFetch();
      if (resp.status === 401) {
        throw new Error("登录态已失效（续期后仍返回 401），请重新打开 Trae 完成登录后再运行");
      }
    }
    if (resp.status === 403) {
      throw new Error("服务端拒绝访问（403），可能是客户端版本/设备指纹过期，请更新 Trae 客户端后重试");
    }
    return resp;
  }

  return { lib: auth, host, userId: uid, warnings, post };
}

/* ------------------------- 输出 / 脱敏 ------------------------- */

const SENSITIVE_KEYS = ["token", "accesstoken", "refreshtoken", "userid", "uid", "password", "secret", "authorization"];

function sanitize(obj) {
  if (obj == null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(sanitize);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.some((s) => k.toLowerCase().includes(s))) {
      out[k] = v != null ? "***" : v;
    } else if (v && typeof v === "object") {
      out[k] = sanitize(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function finish(result, exitCode, humanLines) {
  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const lines = (humanLines || []).filter(Boolean);
    if (result.ok) {
      for (const l of lines) console.log(l);
    } else if (lines.length) {
      for (const l of lines) console.error(l);
    } else {
      console.error(result.error || "未知错误");
    }
    for (const w of result.warnings || []) console.warn("[warn] " + w);
  }
  process.exitCode = exitCode;
}

/* ------------------------- 主流程 ------------------------- */

async function main() {
  const warnings = [];

  let client;
  try {
    client = await createClient();
    warnings.push(...client.warnings);
  } catch (e) {
    return finish({ ok: false, stage: "init", error: e.message, warnings }, 1, [`[初始化失败] ${e.message}`]);
  }

  const today = localDateString();

  /* 1) 查询今日状态 */
  let resp;
  try {
    resp = await client.post(STATUS_PATH, {});
  } catch (e) {
    return finish(
      { ok: false, stage: "status", error: "网络请求失败: " + e.message, warnings },
      2,
      ["== Trae Work 每日签到 ==", `签到日   : ${today}`, "签到状态  : 读取失败", "原因      : " + e.message]
    );
  }

  const raw = resp.json || {};
  const p = pickPayload(raw);
  const httpOk = resp.status >= 200 && resp.status < 300;
  const statusOk = httpOk && (isOkCode(raw.code) || raw.success === true || (raw.code === undefined && p.checked_in !== undefined));

  if (!statusOk) {
    const msg = pickMessage(raw, p) || `HTTP ${resp.status}`;
    return finish(
      { ok: false, stage: "status", http_status: resp.status, error: msg, raw: sanitize(raw), warnings },
      2,
      ["== Trae Work 每日签到 ==", `签到日   : ${today}`, "签到状态  : 读取失败", "原因      : " + msg]
    );
  }

  const serverDate = pickDate(p) || pickDate(raw) || null;
  const dateMismatch = !!serverDate && serverDate !== today;
  const checkedIn = p.checked_in === true;
  const credits = num(p.credits);
  const extra = num(p.extra_credits);

  const statusView = {
    checked_in: checkedIn,
    credits: credits,
    extra_credits: extra,
    server_date: serverDate,
    local_date: today,
  };

  // 今日已签（且日期一致）直接结束
  if (checkedIn && (!dateMismatch || NO_RECLAIM)) {
    if (dateMismatch) warnings.push(`服务端显示已签，但日期为 ${serverDate}（本地 ${today}），已按 --no-reclaim 跳过校验`);
    return finish(
      {
        ok: true,
        status_read: true,
        checked_in: true,
        checked_in_now: false,
        checkin_date: serverDate || today,
        status: statusView,
        warnings,
      },
      0,
      [
        "== Trae Work 每日签到 ==",
        `签到日   : ${serverDate || today}`,
        "今日已签 : 是（跳过领取）",
        `明日可领 : 基础 ${credits ?? "?"}${extra !== null ? " + 额外 " + extra : ""}`,
      ]
    );
  }

  if (checkedIn && dateMismatch) {
    warnings.push(`服务端显示已签，但日期为 ${serverDate}，与本地 ${today} 不一致（疑似仍在上一服务日），已补发一次 claim 校验`);
  }

  /* 2) 领取 */
  let claimResp;
  try {
    claimResp = await client.post(CLAIM_PATH, {});
  } catch (e) {
    return finish(
      { ok: false, stage: "claim", status_read: true, error: "网络请求失败: " + e.message, status: statusView, warnings },
      3,
      ["== Trae Work 每日签到 ==", `签到日   : ${today}`, "今日已签 : 否", "签到结果 : 失败（网络请求失败）", "原因     : " + e.message]
    );
  }

  const cj = claimResp.json || {};
  const cp = pickPayload(cj);
  const cHttpOk = claimResp.status >= 200 && claimResp.status < 300;
  const cCodeOk = isOkCode(cj.code) || cj.success === true || cp.success === true;
  const gained = pickGained(cp) !== null ? pickGained(cp) : pickGained(cj);
  const claimMsg = pickMessage(cp, cj) || `HTTP ${claimResp.status}`;
  const already = claimResp.status === 409 || looksAlready(cj, cp);

  const baseResult = {
    status_read: true,
    checked_in: true,
    status: statusView,
    claim: sanitize(cj),
    warnings,
  };

  // 只认 code/success；拿到积分明细则一定算成功
  if (cHttpOk && cCodeOk) {
    if (gained === null) warnings.push("服务端返回成功但未包含积分数额，已按成功处理");
    return finish(
      {
        ok: true,
        ...baseResult,
        checked_in_now: true,
        checkin_date: today,
        gained_credits: gained,
        server_gained_credits: gained,
        claim_message: claimMsg,
      },
      0,
      [
        "== Trae Work 每日签到 ==",
        `签到日   : ${today}`,
        "今日已签 : 否",
        gained !== null ? `签到成功 : 领取积分 ${gained}` : "签到成功 : 已领取（未返回积分明细）",
      ]
    );
  }

  // 服务端明确表示今天已经签过
  if (cHttpOk && already) {
    return finish(
      {
        ok: true,
        ...baseResult,
        checked_in_now: false,
        checkin_date: serverDate || today,
        gained_credits: null,
        claim_message: claimMsg,
      },
      0,
      ["== Trae Work 每日签到 ==", `签到日   : ${serverDate || today}`, "今日已签 : 是", `说明     : ${claimMsg}`]
    );
  }

  // 其余一律按失败处理（包括 风控拦截 / 配额不足 / code≠0 却带了 checked_in:true）
  return finish(
    {
      ok: false,
      stage: "claim",
      status_read: true,
      error: claimMsg,
      status: statusView,
      claim: sanitize(cj),
      warnings,
    },
    3,
    [
      "== Trae Work 每日签到 ==",
      `签到日   : ${today}`,
      "今日已签 : 否",
      "签到结果 : 失败",
      "原因     : " + claimMsg,
      cj.code !== undefined ? "服务端码 : " + String(cj.code) : "",
    ]
  );
}

/* ------------------------- 入口 ------------------------- */

(async () => {
  if (!acquireLock()) {
    finish({ ok: false, stage: "lock", error: `另一个签到进程正在运行（lock: ${LOCK_FILE}）` }, 4, [`[跳过] 另一个签到进程正在运行（lock: ${LOCK_FILE}）`]);
    return;
  }
  try {
    await main();
  } catch (e) {
    finish({ ok: false, stage: "uncaught", error: e && e.message ? e.message : String(e) }, 1, [`[未捕获异常] ${e && e.message ? e.message : String(e)}`]);
  } finally {
    releaseLock();
  }
})();
//（注：内容由AI生成）
