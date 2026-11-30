/* 给痛苦一个名字 · 本地静态服务 + 模型代理（零依赖）
 *
 * 作用：
 *   1. 托管当前目录的静态站点（也可直接用 python -m http.server，只是没有模型能力）
 *   2. 把浏览器请求转发到 OpenAI 兼容接口，避免把 API Key 放进前端代码
 *
 * 启动（PowerShell）：
 *   $env:LLM_API_KEY="你的智谱 Key"
 *   node server.mjs
 *   浏览器打开 http://127.0.0.1:8123
 *
 * 可选环境变量：
 *   LLM_BASE_URL  默认 https://open.bigmodel.cn/api/paas/v4
 *   LLM_MODEL     默认 glm-4-flash
 *   PORT          默认 8123（云端由平台注入）
 *   HOST          默认 127.0.0.1（云端设为 0.0.0.0）
 */
import http from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import * as db from './lib/db.mjs';
import * as auth from './lib/auth.mjs';
import * as alipay from './lib/alipay.mjs';
import { sendJSON, sendText, readBody, parseCookies, serializeCookie, redirect } from './lib/http.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8123);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = (process.env.LLM_API_KEY || process.env.ZHIPU_API_KEY || '').trim();
const BASE_URL = (process.env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
const MODEL = process.env.LLM_MODEL || 'glm-4-flash';
const LIBRARY_PATH = path.join(ROOT, 'data', 'concepts.json');
const LIBRARY_REL = 'data/concepts.json';

/* ---------- 账号与支付配置 ---------- */

const PRODUCT = 'growth_unlock';
const PRICE_CENTS = Number(process.env.PRICE_CENTS || 1990);
const AI_QUOTA = Number(process.env.AI_QUOTA || 30);

function readLocalFile(name) {
  try {
    return readFileSync(path.join(ROOT, name), 'utf8').trim();
  } catch (err) {
    return '';
  }
}

const DB_URL = (process.env.DATABASE_URL || readLocalFile('db.url')).trim();
const PUBLIC_BASE = (process.env.BASE_URL || readLocalFile('base.url') || '').replace(/\/+$/, '');
const SESSION_SECRET = process.env.SESSION_SECRET || '';

// 本地密钥文件（模板已生成，填写后生效；环境变量优先级更高）
const LOCAL_APP_ID = readLocalFile('alipay.appid');
const LOCAL_PRIVATE_KEY = readLocalFile('alipay.private');
const LOCAL_PUBLIC_KEY = readLocalFile('alipay.public');

function realKeyFile(value) {
  const text = String(value || '').trim();
  if (!text || text.indexOf('粘贴') > -1) return false;
  if (text.indexOf('BEGIN') > -1) return true;
  return text.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(text);
}

const LOCAL_APP_ID_OK = /^\d{10,}$/.test(LOCAL_APP_ID);
const LOCAL_PRIVATE_OK = realKeyFile(LOCAL_PRIVATE_KEY);
const LOCAL_PUBLIC_OK = realKeyFile(LOCAL_PUBLIC_KEY);

function loadSandboxConfig() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, '.alipay-sandbox.json'), 'utf8'));
  } catch (err) {
    return null;
  }
}

const ALIPAY_ENV = process.env.ALIPAY_ENV ||
  ((process.env.ALIPAY_APP_ID || LOCAL_APP_ID_OK) ? 'production' : 'sandbox');
// 本地密钥文件只在生产模式生效；沙箱模式必须用沙箱应用，避免把生产私钥和沙箱 appId 混用
const useLocalKeys = ALIPAY_ENV === 'production';
const sandbox = ALIPAY_ENV === 'sandbox' ? loadSandboxConfig() : null;
const sandboxApp = (sandbox && Array.isArray(sandbox.appIds) && sandbox.appIds[0]) || null;

alipay.configure({
  env: ALIPAY_ENV,
  appId: process.env.ALIPAY_APP_ID ||
    (useLocalKeys && LOCAL_APP_ID_OK ? LOCAL_APP_ID : '') || (sandboxApp && sandboxApp.appId) || '',
  privateKey: process.env.ALIPAY_PRIVATE_KEY ||
    (useLocalKeys && LOCAL_PRIVATE_OK ? LOCAL_PRIVATE_KEY : '') ||
    (sandboxApp && (sandboxApp.appPrivatePkcsKey || sandboxApp.appPrivateKey)) || '',
  publicKey: process.env.ALIPAY_PUBLIC_KEY ||
    (useLocalKeys && LOCAL_PUBLIC_OK ? LOCAL_PUBLIC_KEY : '') ||
    (sandboxApp && sandboxApp.alipayPublicKey) || '',
  sellerId: process.env.ALIPAY_SELLER_ID || (sandboxApp && sandboxApp.pid) || '',
  gateway: process.env.ALIPAY_GATEWAY ||
    (ALIPAY_ENV === 'sandbox'
      ? 'https://openapi-sandbox.dl.alipaydev.com/gateway.do'
      : 'https://openapi.alipay.com/gateway.do'),
  authUrl: process.env.ALIPAY_AUTH_URL ||
    (ALIPAY_ENV === 'sandbox'
      ? 'https://openauth-sandbox.dl.alipaydev.com/oauth2/publicAppAuthorize.htm'
      : 'https://openauth.alipay.com/oauth2/publicAppAuthorize.htm'),
  notifyUrl: process.env.ALIPAY_NOTIFY_URL || (PUBLIC_BASE ? PUBLIC_BASE + '/api/pay/notify' : ''),
  baseUrl: PUBLIC_BASE
});

auth.configure({ secret: SESSION_SECRET || (DB_URL ? 'local-dev-session-secret' : '') });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

/* ---------- 概念库：服务端读取（模型只能看到这里的内容） ---------- */

let libraryCache = { mtimeMs: 0, data: null };

function loadLibrary() {
  let info;
  try {
    info = statSync(LIBRARY_PATH);
  } catch (err) {
    return null;
  }
  if (!libraryCache.data || info.mtimeMs !== libraryCache.mtimeMs) {
    libraryCache = {
      mtimeMs: info.mtimeMs,
      data: JSON.parse(readFileSync(LIBRARY_PATH, 'utf8'))
    };
  }
  return { ...libraryCache.data, _mtime: info.mtimeMs };
}

function usableConcepts(lib) {
  return ((lib && lib.concepts) || []).filter(function (c) {
    return c && c.id && c.review_status !== 'rejected';
  });
}

function findConcept(lib, id) {
  return usableConcepts(lib).find(function (c) { return c.id === id; }) || null;
}

/* ---------- 提示词与输出规整 ---------- */

const SYSTEM_REPORT = [
  '你是一个基于心理学概念的理解报告撰写者。你只解释已经匹配到的概念，不重新访谈，不做诊断。',
  '',
  '必须遵守：',
  '1. 只能使用给定的概念定义与机制，不引入新的概念名。',
  '2. 不虚构文献、作者、研究或数据；来源由系统另外展示，你不要输出引用。',
  '3. 不把一般理论机制断言为该用户的确定成因，使用「可能」「一种解释是」这类措辞。',
  '4. 不推断用户未提供的童年、家庭、创伤或人格类型。',
  '5. 用户自愿补充的早年经历，只能作为待探索的假设，不能写成事实。',
  '6. 不替用户或对方下结论，不评价谁对谁错。',
  '7. 用日常语言，克制、具体，避免教材式堆砌与空洞安慰。',
  '',
  '只输出严格的 JSON，不要 markdown 代码块，不要任何额外文字。JSON 结构：',
  '{',
  '  "concept_explanation": ["2 段，解释这个概念是什么、一般出现在什么情境"],',
  '  "mechanism": ["2 段，解释可能形成或维持它的机制"],',
  '  "cycle": ["3 到 5 步，描述这个循环如何发生"],',
  '  "links": [{"fact": "用户明确说过的内容", "interpretation": "基于理论的可能解释", "certainty": "fact" | "hypothesis" | "guess"}],',
  '  "summary": "一段个性化总结，150 字以内",',
  '  "origins_note": "仅当用户提供了早年经历时，写 2 到 3 句谨慎的待探索说明；否则为空字符串"',
  '}'
].join('\n');

const DEPTH_TEXT = {
  present: '理解当下：只分析当前的情绪、认知、行为和关系互动',
  origins: '探索形成因素：在用户自愿提供的信息范围内，谨慎讨论更早经历的可能影响',
  combined: '两者结合：先理解当下，再谨慎讨论形成因素'
};

function clipText(value, max) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function listOf(value, max, limit) {
  if (!Array.isArray(value)) return [];
  return value.map(function (v) { return clipText(v, max); })
    .filter(Boolean)
    .slice(0, limit || 8);
}

function joinList(value, sep) {
  const list = listOf(value, 400, 12);
  return list.length ? list.join(sep) : '未提供';
}

function buildReportPrompt(concept, payload) {
  const profile = payload.profile && typeof payload.profile === 'object' ? payload.profile : {};
  const answers = Array.isArray(payload.answers)
    ? payload.answers
        .map(function (a) {
          if (typeof a === 'string') return clipText(a, 400);
          if (a && typeof a === 'object' && !a.skipped) return clipText(a.text, 400);
          return '';
        })
        .filter(Boolean)
        .slice(0, 10)
    : [];

  return [
    '【概念库条目】（由服务端按 id 从概念库读取，禁止改写或替换）',
    'id：' + concept.id,
    '名称：' + concept.name + '（' + concept.plain + '）',
    '学科：' + (concept.discipline || '未标注'),
    '定义：' + concept.definition,
    '解释要点：' + (concept.explanation || []).join(' '),
    '可能机制：' + (concept.mechanism || []).join(' '),
    '典型循环：' + (concept.cycle || []).join(' → '),
    '不适用情境：' + (concept.nonApplicable || []).join('；'),
    '证据局限：' + (concept.limits || '未标注'),
    '',
    '【用户档案】（用户明确提供的内容）',
    '原始描述：' + clipText(payload.raw, 4000),
    '补充回答：' + (answers.length ? answers.join('；') : '无'),
    '情境：' + joinList(profile.context, '、'),
    '情绪：' + joinList(profile.emotions, '、'),
    '想法：' + joinList(profile.thoughts, '；'),
    '行为：' + joinList(profile.behaviors, '、'),
    '身体反应：' + joinList(profile.body, '、'),
    '可能的需要（推测）：' + joinList(profile.needs, '、'),
    '',
    '【探索深度】' + (DEPTH_TEXT[payload.depth] || DEPTH_TEXT.present),
    '【用户自愿补充的早年经历】' +
      (clipText(payload.originsText, 1200) || '未提供'),
    '',
    '请按 system 中约定的 JSON 结构输出。如果用户没有提供早年经历，不要推断，origins_note 返回空字符串。'
  ].join('\n');
}

function extractJSON(content) {
  let text = String(content).trim();
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no_json');
  return JSON.parse(text.slice(start, end + 1));
}

function normalizeLinks(value) {
  const allowed = { fact: 'fact', hypothesis: 'hypothesis', guess: 'guess' };
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).map(function (item) {
    if (!item || typeof item !== 'object') return null;
    const fact = clipText(item.fact, 120);
    const interpretation = clipText(item.interpretation, 260);
    if (!fact || !interpretation) return null;
    return {
      fact: fact,
      interpretation: interpretation,
      certainty: allowed[item.certainty] || 'hypothesis'
    };
  }).filter(Boolean);
}

function normalizeReport(data) {
  return {
    explanation: listOf(data.concept_explanation, 600, 4),
    mechanism: listOf(data.mechanism, 600, 4),
    cycle: listOf(data.cycle, 120, 6),
    links: normalizeLinks(data.links),
    summary: clipText(data.summary, 500),
    originsNote: clipText(data.origins_note, 600)
  };
}

/**
 * 模型偶尔少给段数。缺失的部分用概念库里的原文补齐，
 * 保证「解释 ≥2 段 / 机制 ≥1 段 / 循环 ≥3 步」，补的是库内容而不是新生成的文字。
 */
function fillFromConcept(report, concept) {
  const explanation = report.explanation.slice();
  (concept.explanation || []).forEach(function (p) {
    if (explanation.length < 2 && explanation.indexOf(p) === -1) explanation.push(p);
  });

  let mechanism = report.mechanism.slice();
  if (!mechanism.length && (concept.mechanism || []).length) {
    mechanism = concept.mechanism.slice(0, 2);
  }

  let cycle = report.cycle.slice();
  if (cycle.length < 3 && (concept.cycle || []).length >= 3) {
    cycle = concept.cycle.slice();
  }

  return {
    explanation: explanation,
    mechanism: mechanism,
    cycle: cycle,
    links: report.links,
    summary: report.summary,
    originsNote: report.originsNote
  };
}

async function callModel(messages, maxTokens, jsonMode) {
  const body = {
    model: MODEL,
    messages: messages,
    stream: false,
    temperature: 0.3,
    max_tokens: maxTokens || 2200
  };
  // 智谱 GLM-4.5 及以上是混合思考模型：默认先输出 reasoning_content，
  // 会吃掉 max_tokens 导致 content 为空。这里默认关闭思考，可用 LLM_THINKING=on 打开。
  if (/bigmodel\.cn/.test(BASE_URL) && /^glm-(4\.[5-9]|5|6|7)/i.test(MODEL) && process.env.LLM_THINKING !== 'on') {
    body.thinking = { type: 'disabled' };
  }
  // 阿里云百炼（含私有业务空间）用 enable_thinking 关闭思考，
  // 否则 reasoning_content 会先占满 max_tokens，content 为空。
  if (/aliyuncs\.com/.test(BASE_URL) && process.env.LLM_THINKING !== 'on') {
    body.enable_thinking = false;
  }
  // 需要严格 JSON 的接口：智谱支持 json_object 模式，可显著减少格式错误。
  // 其他服务商不一定支持该字段，因此只在确认兼容时启用；LLM_JSON_MODE=off 可关闭。
  if (jsonMode && /bigmodel\.cn/.test(BASE_URL) && process.env.LLM_JSON_MODE !== 'off') {
    body.response_format = { type: 'json_object' };
  }

  const upstream = await fetch(BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + API_KEY
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000)
  });

  const text = await upstream.text();
  if (!upstream.ok) {
    const err = new Error('upstream_' + upstream.status);
    err.body = text.slice(0, 400);
    throw err;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error('upstream_not_json');
  }
  const content = data && data.choices && data.choices[0] && data.choices[0].message &&
    data.choices[0].message.content;
  if (!content) throw new Error('empty_content');
  return content;
}

/**
 * 需要严格 JSON 的场景：解析失败时补一句修复提示重试一次。
 * 只在失败时多一次请求，正常情况不增加延迟。
 */
async function callModelJSON(system, user, maxTokens) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const suffix = attempt === 0 ? '' :
      '\n\n注意：上一次输出不是合法 JSON。请只输出一个合法的 JSON 对象，字符串内部不要出现未转义的英文双引号，不要输出 markdown 代码块或解释文字。';
    const content = await callModel([
      { role: 'system', content: system },
      { role: 'user', content: user + suffix }
    ], maxTokens, true);
    try {
      return extractJSON(content);
    } catch (err) {
      if (attempt === 1) throw err;
    }
  }
}

/* ---------- 接口：概念库统计 ---------- */

function handleLibraryStats(res) {
  const lib = loadLibrary();
  if (!lib) {
    sendJSON(res, 503, { ok: false, error: '概念库未找到：' + LIBRARY_REL });
    return;
  }
  const counts = { approved: 0, pending_review: 0, rejected: 0 };
  (lib.concepts || []).forEach(function (c) {
    const key = c.review_status || 'pending_review';
    if (counts[key] === undefined) counts[key] = 0;
    counts[key] += 1;
  });
  sendJSON(res, 200, {
    ok: true,
    source: LIBRARY_REL,
    updatedAt: new Date(lib._mtime).toISOString(),
    total: (lib.concepts || []).length,
    usable: usableConcepts(lib).length,
    byReviewStatus: counts,
    concepts: usableConcepts(lib).map(function (c) {
      return { id: c.id, name: c.name, review_status: c.review_status || 'pending_review' };
    })
  });
}

/* ---------- 接口：识别（检索候选 + 模型排序 + 至多 2 个追加追问） ---------- */

const SYSTEM_IDENTIFY = [
  '你是一个情感痛苦的识别助手。你的任务是把用户的描述与给定的候选概念对照，挑出最贴合的几个方向；',
  '这不是诊断，也不是治疗，不要给用户贴人格标签。',
  '',
  '必须遵守：',
  '1. 只能从【候选概念】里选择 id，绝对不能编造概念、也不能引入候选之外的术语。',
  '2. 不做临床诊断，不把一次反应说成固定人格或依恋类型。',
  '3. 不虚构文献、作者、研究或数据。',
  '4. 只依据用户明确说过的内容判断。信息足够、且确实存在符合的概念库模式时，给出 3 到 4 个候选，按贴合程度从强到弱排列；',
  '   如果内容不属于概念库的议题（例如日常琐事、躯体不适、第三方事件、已经解决的冲突），即使信息完整也必须返回空数组，不要为凑数给候选。',
  '5. 如果线索不足以选出任何候选，candidates 返回空数组，并在 note 里说明还缺什么。',
  '6. 不要重复【已经问过的问题】；不要问“你感觉怎么样”这类泛泛的问题。',
  '',
  '【是否需要追问】先清点已知信息，四项分别是：',
  '  A 具体事件或互动：谁做了什么、发生了什么；',
  '  B 明确的情绪词：不安、委屈、生气、空、难受等；',
  '  C 具体行为或身体反应：看手机、追问、失眠、心口发紧等；',
  '  D 一段明确的关系：恋爱、暧昧、刚分手、同事、家人等。',
  '命中 3 项及以上：信息已经足够，必须直接给候选，follow_up_questions 返回空数组。',
  '命中 2 项及以下：可以追问，最多 2 个；每个问题只针对缺失的那一项，能问 1 个就不要问 2 个。',
  '',
  '示例：',
  '  「我总觉得不对劲」→ 只有 B，追问。',
  '  「分开之后我过得还行吧」→ 只有 B 和 D，追问。',
  '  「我总觉得是我有问题」→ 只有 B 和 A 的心理内容，缺事件，追问。',
  '  「他回消息慢我就一直看手机、睡不着」→ A/B/C/D 齐全，不追问，直接给候选。',
  '  「我跟他最近有点怪，说不上来」→ 只有 D，追问。',
  '',
  '注意：追问不是为了确认你已经判断出的概念；如果四项齐全，即使仍有两个候选，也不要问，用 note 说明不确定性即可。',
  '四项齐全且确实符合概念库议题时，请给满 3 到 4 个候选，并在 reason 里说明它与前一个候选的区别；用户需要能横向比较。',
  '反例（必须返回空数组）：',
  '  「堵车堵了一个小时，烦死了，到家就好了」→ 日常烦躁，无反复模式。',
  '  「我对海鲜过敏，吃了会起疹子」→ 躯体反应，不是情绪议题。',
  '  「朋友失恋了，我陪她聊了一晚上」→ 第三人称，非用户自身痛苦。',
  '  「他迟到半小时，道歉了我们就去吃饭了」→ 冲突已解决。',
  '',
  '只输出严格的 JSON，不要 markdown 代码块，不要任何额外文字。JSON 结构：',
  '{',
  '  "candidates": [{"id": "候选概念 id", "reason": "依据用户原话的线索，15 到 35 字"}],',
  '  "follow_up_questions": [{"question": "一句提问", "options": ["选项一", "选项二", "选项三"]}],',
  '  "confidence": "较高" | "中等" | "有限",',
  '  "note": "一句关于匹配不确定性的说明，没有就空字符串"',
  '}'
].join('\n');

function scoreConcept(concept, text) {
  let score = 0;
  let words = 0;
  (concept.signals || []).forEach(function (sig) {
    const found = (sig.words || []).filter(function (w) {
      return w && text.indexOf(w) > -1;
    });
    if (found.length) {
      score += (sig.w || 1) + Math.min(found.length - 1, 2) * 0.5;
      words += found.length;
    }
  });
  return { concept: concept, score: score, words: words };
}

function retrieveConcepts(lib, text, limit) {
  const scored = usableConcepts(lib)
    .map(function (c) { return scoreConcept(c, text); })
    .sort(function (a, b) { return b.score - a.score; });
  const hit = scored.filter(function (r) { return r.score > 0; });
  const pool = hit.length >= 3 ? hit : scored;
  return pool.slice(0, limit).map(function (r) { return r.concept; });
}

function buildIdentifyPrompt(pool, payload, round) {
  const answers = Array.isArray(payload.answers)
    ? payload.answers.map(function (a) {
        if (typeof a === 'string') return { text: clipText(a, 300), skipped: false };
        if (a && typeof a === 'object') return { text: clipText(a.text, 300), skipped: !!a.skipped };
        return null;
      }).filter(function (a) { return a && a.text; }).slice(0, 12)
    : [];

  const asked = Array.isArray(payload.askedQuestions)
    ? payload.askedQuestions.map(function (q) { return clipText(q, 80); }).filter(Boolean).slice(0, 12)
    : [];

  const candidateText = pool.map(function (c) {
    return [
      '- id: ' + c.id,
      '  名称：' + c.name + '（' + c.plain + '）',
      '  定义：' + c.definition,
      '  典型表现：' + (c.indicators || []).join('；'),
      '  不适用：' + (c.nonApplicable || []).join('；')
    ].join('\n');
  }).join('\n');

  return [
    '【候选概念】（只能从这里选）',
    candidateText,
    '',
    '【用户最初描述】',
    clipText(payload.raw, 3000),
    '',
    '【已收集的回答】',
    answers.length
      ? answers.map(function (a, i) { return (i + 1) + '. ' + (a.skipped ? '（已跳过）' : a.text); }).join('\n')
      : '无',
    '',
    '【已经问过的问题】',
    asked.length ? asked.join('\n') : '无',
    '',
    '【已追加追问轮次】' + round,
    round >= 1
      ? '已经追问过一轮：不要再提出新的问题，follow_up_questions 必须返回空数组。'
      : '如果还需要补充信息，最多提出 2 个针对性问题。',
    '',
    '请按 system 中约定的 JSON 结构输出。'
  ].join('\n');
}

/* ---------- 追问闸门：四项信息清点 ---------- */

const INFO_PATTERNS = {
  A: /(那天|昨天|前天|最近|每次|当时|后来|因为|的时候|吵架|分手|回消息|见面|约会|冷战|说好)/,
  B: /(难受|难过|委屈|生气|愤怒|害怕|恐惧|焦虑|不安|心慌|失落|失望|空|孤独|烦|累|疲惫|愧疚|自责|羞耻|嫉妒|无助|崩溃|麻木|压抑)/,
  C: /(看手机|翻聊天|反复看|发消息|追问|道歉|忍着|忍住|装作|假装|失眠|睡不着|吃不下|心口|胸口|心里堵|堵得慌|发抖|哭)/,
  D: /(他|她|对象|男朋友|女朋友|男友|女友|前任|老公|老婆|伴侣|喜欢的人|暗恋|分手|分开|暧昧|在一起|交往|恋爱|异地|相亲|约会)/
};

/**
 * A 只看用户最初描述（追问回答里出现"最近"不代表有具体事件）；
 * B/C/D 看描述 + 回答的合并文本。
 */
function assessInformation(rawText, fullText) {
  const hit = {
    A: INFO_PATTERNS.A.test(rawText) || rawText.length >= 40,
    B: INFO_PATTERNS.B.test(fullText),
    C: INFO_PATTERNS.C.test(fullText),
    D: INFO_PATTERNS.D.test(fullText)
  };
  const missing = ['A', 'B', 'C', 'D'].filter(function (key) { return !hit[key]; });
  return { score: 4 - missing.length, missing: missing, hit: hit };
}

const FALLBACK_QUESTIONS = {
  A: {
    text: '能具体说说最近发生了什么吗？哪怕只是一个小场景。',
    options: ['他几天没回我消息', '我们吵了一架', '他突然变得很冷淡']
  },
  D: {
    text: '这段关系对你来说是什么？',
    options: ['正在交往', '暧昧、还没确定', '已经分开了']
  },
  B: {
    text: '那时候最主要的感受是什么？',
    options: ['不安、心慌', '委屈、难受', '空、提不起劲']
  },
  C: {
    text: '当时你做了什么，或者身体有什么反应？',
    options: ['一直看手机', '想问又没问', '睡不着、心口发紧']
  }
};

function fallbackQuestions(missing) {
  return missing.slice(0, 2).map(function (key) {
    return { text: FALLBACK_QUESTIONS[key].text, options: FALLBACK_QUESTIONS[key].options.slice(0, 3) };
  });
}

const PLACEHOLDER_OPTION = /^(选项\s*[一二三四1-4]|[A-D]|比如|例如|其他|其它|以上|都不是)/;

function cleanOptions(value) {
  return listOf(value, 16, 3).filter(function (opt) {
    return !PLACEHOLDER_OPTION.test(opt);
  });
}

function normalizeIdentify(data, pool, round) {  const allowed = new Set(pool.map(function (c) { return c.id; }));
  const seen = new Set();
  const candidates = [];

  (Array.isArray(data.candidates) ? data.candidates : []).forEach(function (item) {
    if (!item || typeof item !== 'object') return;
    const id = clipText(item.id, 64);
    if (!id || !allowed.has(id) || seen.has(id)) return;
    const concept = pool.find(function (c) { return c.id === id; });
    if (!concept) return;
    seen.add(id);
    candidates.push({
      conceptId: id,
      name: concept.name,
      plain: concept.plain,
      scene: (concept.indicators || [])[0] || '',
      reason: clipText(item.reason, 120)
    });
  });

  const followUps = [];
  if (round < 1) {
    (Array.isArray(data.follow_up_questions) ? data.follow_up_questions : []).forEach(function (item) {
      if (followUps.length >= 2) return;
      if (!item || typeof item !== 'object') return;
      const text = clipText(item.question, 80);
      if (!text) return;
      const options = cleanOptions(item.options);
      // 选项是占位词或不足两个，交给服务端兜底问题，避免前端出现「选项一」
      if (options.length < 2) return;
      followUps.push({ text: text, options: options });
    });
  }

  const confidence = ['较高', '中等', '有限'].indexOf(data.confidence) > -1 ? data.confidence : '有限';

  return {
    candidates: candidates.slice(0, 4),
    followUps: followUps,
    confidence: confidence,
    note: clipText(data.note, 160)
  };
}

/**
 * 模型偶尔只给 1–2 个候选，但产品需要 3–4 个方向供比较。
 * 从检索池按顺序补齐，理由用概念的一句话说明，避免编造匹配依据。
 */
function padCandidates(candidates, pool, target) {
  const list = candidates.slice();
  const seen = new Set(list.map(function (c) { return c.conceptId; }));
  pool.forEach(function (c) {
    if (list.length >= target || seen.has(c.id)) return;
    seen.add(c.id);
    list.push({
      conceptId: c.id,
      name: c.name,
      plain: c.plain,
      scene: (c.indicators || [])[0] || '',
      reason: '与你的描述有一部分相似：' + c.plain
    });
  });
  return list;
}

async function handleIdentify(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJSON(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    return;
  }

  const lib = loadLibrary();
  if (!lib) {
    sendJSON(res, 503, { ok: false, error: '概念库未找到：' + LIBRARY_REL });
    return;
  }

  const raw = clipText(payload.raw, 3000);
  if (raw.length < 2) {
    sendJSON(res, 400, { ok: false, error: 'raw 太短' });
    return;
  }

  const answers = Array.isArray(payload.answers) ? payload.answers : [];
  const combined = [raw]
    .concat(answers.map(function (a) {
      if (typeof a === 'string') return a;
      return a && typeof a === 'object' && !a.skipped ? (a.text || '') : '';
    }))
    .join('\n');

  const pool = retrieveConcepts(lib, combined, 8);
  if (!pool.length) {
    sendJSON(res, 200, { ok: true, candidates: [], followUps: [], confidence: '有限', note: '概念库为空', meta: { retrieved: [] } });
    return;
  }

  if (!API_KEY) {
    sendJSON(res, 503, { ok: false, error: '未配置 LLM_API_KEY' });
    return;
  }

  const round = Math.max(0, Math.min(1, Number(payload.followUpRounds) || 0));

  try {
    const parsed = await callModelJSON(SYSTEM_IDENTIFY, buildIdentifyPrompt(pool, payload, round), 900);

    const result = normalizeIdentify(parsed, pool, round);

    // 四项信息清点：足够则不再追问；不足且模型没问，则补一个针对性问题
    const gate = assessInformation(raw, combined);
    if (round >= 1 || gate.score >= 3) {
      result.followUps = [];
    } else if (!result.followUps.length) {
      result.followUps = fallbackQuestions(gate.missing);
    }

    // 产品要求信息足够时展示 3–4 个候选；模型给少了就从检索池按顺序补齐
    if (gate.score >= 3 && result.candidates.length > 0 && result.candidates.length < 3) {
      result.candidates = padCandidates(result.candidates, pool, 3);
    }

    sendJSON(res, 200, {
      ok: true,
      candidates: result.candidates,
      followUps: result.followUps,
      confidence: result.confidence,
      note: result.note,
      meta: {
        model: MODEL,
        source: LIBRARY_REL,
        retrieved: pool.map(function (c) { return c.id; }),
        round: round
      }
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? '模型响应超时' : '识别失败';
    sendJSON(res, 502, {
      ok: false,
      error: reason,
      detail: err && err.message ? String(err.message) : ''
    });
  }
}

/* ---------- 接口：生成理解报告（服务端读取概念） ---------- */

async function handleReport(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJSON(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    return;
  }

  const lib = loadLibrary();
  if (!lib) {
    sendJSON(res, 503, { ok: false, error: '概念库未找到：' + LIBRARY_REL });
    return;
  }

  const conceptId = clipText(payload.conceptId, 64);
  if (!conceptId) {
    sendJSON(res, 400, { ok: false, error: '缺少 conceptId' });
    return;
  }

  const concept = findConcept(lib, conceptId);
  if (!concept) {
    sendJSON(res, 400, {
      ok: false,
      error: 'concept_not_found',
      message: '概念库里没有这个 id，或该条目已驳回',
      conceptId: conceptId
    });
    return;
  }

  if (!API_KEY) {
    sendJSON(res, 503, { ok: false, error: '未配置 LLM_API_KEY' });
    return;
  }

  try {
    const parsed = await callModelJSON(SYSTEM_REPORT, buildReportPrompt(concept, payload), 2200);

    sendJSON(res, 200, {
      ok: true,
      concept: {
        id: concept.id,
        name: concept.name,
        review_status: concept.review_status || 'pending_review'
      },
      report: fillFromConcept(normalizeReport(parsed), concept),
      meta: { model: MODEL, source: LIBRARY_REL, libraryUpdatedAt: new Date(lib._mtime).toISOString() }
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? '模型响应超时' : '模型生成失败';
    sendJSON(res, 502, {
      ok: false,
      error: reason,
      detail: err && err.message ? String(err.message) : '',
      upstream: err && err.body ? err.body : ''
    });
  }
}

/* ---------- 接口：把用户场景与所选概念对应起来（板块二第 4 页） ---------- */

const SYSTEM_INTERPRET = [
  '你是「给痛苦一个名字」的理解助手。用户已经选定一个概念，并描述了一段具体经历。',
  '你的任务是把这段经历与概念对应起来，帮助用户确认或修正理解。这不是诊断。',
  '',
  '必须遵守：',
  '1. 只能使用给定概念的定义与指标，不引入新的概念名或理论。',
  '2. 只使用用户明确说过的内容；不推断对方的动机、童年、家庭或人格。',
  '3. 明确区分三类内容：用户说过的事实、基于概念的可能解释、目前无法确定的。',
  '4. 概念只部分贴合或信息不足时，要在 caveat 里直接说明，不要硬套。',
  '5. 用日常语言，克制、具体，每句不超过 60 字。',
  '',
  '只输出严格 JSON，不要 markdown，不要额外文字：',
  '{',
  '  "facts": ["用户明确说过的事实，最多 4 条"],',
  '  "matches": [{"fact": "对应的事实", "interpretation": "与概念的相似之处，可能/相似这类措辞", "certainty": "fact" | "hypothesis"}],',
  '  "unknown": ["仅凭目前描述无法确定的，最多 3 条"],',
  '  "caveat": "概念不完全贴合或信息不足时的说明，没有就空字符串"',
  '}'
].join('\n');

function buildInterpretPrompt(concept, payload) {
  const answers = Array.isArray(payload.answers)
    ? payload.answers.map(function (a) {
        if (typeof a === 'string') return clipText(a, 300);
        return a && typeof a === 'object' && !a.skipped ? clipText(a.text, 300) : '';
      }).filter(Boolean).slice(0, 10)
    : [];
  const scene = Array.isArray(payload.sceneAnswers)
    ? payload.sceneAnswers.map(function (s) {
        if (!s || typeof s !== 'object') return '';
        const q = clipText(s.question, 120);
        const a = s.skipped ? '（跳过）' : clipText(s.text, 400);
        return a ? '问：' + q + '\n答：' + a : '';
      }).filter(Boolean).slice(0, 6)
    : [];

  return [
    '【概念】',
    'id：' + concept.id,
    '名称：' + concept.name + '（' + concept.plain + '）',
    '定义：' + concept.definition,
    '典型表现：' + (concept.indicators || []).join('；'),
    '不适用：' + (concept.nonApplicable || []).join('；'),
    '',
    '【用户最初描述】',
    clipText(payload.raw, 2000),
    '',
    '【板块一已收集的回答】',
    answers.length ? answers.join('；') : '无',
    '',
    '【本次具体场景】',
    scene.length ? scene.join('\n') : '无',
    '',
    '【用户的修正】',
    clipText(payload.correction, 600) || '无',
    '',
    '请按 system 约定的 JSON 结构输出。'
  ].join('\n');
}

function normalizeInterpret(data) {
  const matches = Array.isArray(data.matches)
    ? data.matches.slice(0, 5).map(function (m) {
        if (!m || typeof m !== 'object') return null;
        const fact = clipText(m.fact, 120);
        const interpretation = clipText(m.interpretation, 200);
        if (!fact || !interpretation) return null;
        return {
          fact: fact,
          interpretation: interpretation,
          certainty: m.certainty === 'fact' ? 'fact' : 'hypothesis'
        };
      }).filter(Boolean)
    : [];
  return {
    facts: listOf(data.facts, 140, 4),
    matches: matches,
    unknown: listOf(data.unknown, 140, 3),
    caveat: clipText(data.caveat, 300)
  };
}

async function handleInterpret(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJSON(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    return;
  }

  const lib = loadLibrary();
  if (!lib) {
    sendJSON(res, 503, { ok: false, error: '概念库未找到：' + LIBRARY_REL });
    return;
  }
  const concept = findConcept(lib, clipText(payload.conceptId, 64));
  if (!concept) {
    sendJSON(res, 400, { ok: false, error: 'concept_not_found' });
    return;
  }
  if (!API_KEY) {
    sendJSON(res, 503, { ok: false, error: '未配置 LLM_API_KEY' });
    return;
  }

  try {
    const parsed = await callModelJSON(SYSTEM_INTERPRET, buildInterpretPrompt(concept, payload), 900);
    sendJSON(res, 200, {
      ok: true,
      concept: { id: concept.id, name: concept.name },
      interpretation: normalizeInterpret(parsed),
      meta: { model: MODEL, source: LIBRARY_REL }
    });
  } catch (err) {
    sendJSON(res, 502, {
      ok: false,
      error: err && err.name === 'TimeoutError' ? '模型响应超时' : '模型生成失败',
      detail: err && err.message ? String(err.message) : ''
    });
  }
}

async function handleChat(req, res) {
  if (!API_KEY) {
    sendJSON(res, 503, {
      error: '未配置 LLM_API_KEY。请在启动前设置环境变量，例如：$env:LLM_API_KEY="..."；未配置时前端会自动使用本地规则引擎。'
    });
    return;
  }

  // 板块三的 AI 对话属于付费权益，需要登录 + 权益 + 配额
  if (!db.isReady()) return httpError(res, 503, 'SERVICE_DEGRADED');
  const session = await auth.requireUser(req, res);
  if (!session) return;
  if (!auth.verifyCsrf(req, session)) return httpError(res, 403, 'CSRF');
  const chatPlan = await db.getPlan(session.user.id, PRODUCT, AI_QUOTA);
  if (!chatPlan.unlocked) return httpError(res, 403, 'ENTITLEMENT_REQUIRED');
  const remaining = await db.consumeAiQuota(session.user.id, PRODUCT, AI_QUOTA);
  if (remaining === null) return httpError(res, 429, 'RATE_LIMITED');

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJSON(res, 400, { error: '请求体不是合法 JSON' });
    return;
  }

  const messages = Array.isArray(payload.messages) ? payload.messages : null;
  if (!messages || !messages.length) {
    sendJSON(res, 400, { error: '缺少 messages' });
    return;
  }

  const upstreamBody = JSON.stringify({
    model: MODEL,
    messages,
    stream: false,
    temperature: typeof payload.temperature === 'number' ? payload.temperature : 0.3,
    max_tokens: typeof payload.max_tokens === 'number' ? payload.max_tokens : 1600
  });

  try {
    const upstream = await fetch(BASE_URL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + API_KEY
      },
      body: upstreamBody,
      signal: AbortSignal.timeout(45000)
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(text);
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? '模型响应超时' : '无法连接模型服务';
    sendJSON(res, 502, { error: reason });
  }
}

async function handleStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch (err) {
    res.writeHead(400).end('Bad Request');
    return;
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  // data/ 是服务端数据源，不通过静态目录对外提供；lib/ 与本地配置文件同理
  if (pathname === '/data' || pathname.indexOf('/data/') === 0 ||
      pathname === '/lib' || pathname.indexOf('/lib/') === 0 ||
      pathname === '/db.url' || pathname === '/llm.key' || pathname === '/llm.base' ||
      pathname === '/llm.model' || pathname.indexOf('/.alipay-sandbox') === 0) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
    return;
  }

  const safe = path.normalize(pathname).replace(/^([/\\])+/, '');
  const filePath = path.resolve(ROOT, safe);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    const stats = await stat(filePath);
    if (stats.isDirectory()) {
      res.writeHead(404).end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stats.size,
      'Cache-Control': 'no-cache'
    });
    createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
  }
}

/* ---------- 账号与支付 ---------- */

const NEXT_COOKIE = 'pn_next';

function httpError(res, code, error) {
  sendJSON(res, code, { ok: false, error: error });
}

function clearCookie(name) {
  return serializeCookie(name, '', { maxAge: 0, httpOnly: true, secure: process.env.COOKIE_SECURE === '1' });
}

async function handleAuthStart(req, res, url) {
  if (!PUBLIC_BASE || !alipay.isConfigured()) return httpError(res, 503, 'PAY_UNAVAILABLE');
  const state = crypto.randomBytes(16).toString('hex');
  const next = auth.safeNext(url.searchParams.get('next'));
  redirect(res, alipay.buildAuthUrl(state, PUBLIC_BASE + '/api/auth/alipay/callback'), [
    auth.stateCookie(state),
    serializeCookie(NEXT_COOKIE, next, { maxAge: 600, httpOnly: true, secure: process.env.COOKIE_SECURE === '1' })
  ]);
}

async function handleAuthCallback(req, res, url) {
  const state = url.searchParams.get('state') || '';
  const stored = auth.readState(req);
  if (!state || !stored || state !== stored) {
    redirect(res, '/?auth=state', [clearCookie('pn_state'), clearCookie(NEXT_COOKIE)]);
    return;
  }
  const code = url.searchParams.get('auth_code') || url.searchParams.get('code') || '';
  if (!code || !db.isReady()) {
    redirect(res, '/?auth=fail', [clearCookie('pn_state'), clearCookie(NEXT_COOKIE)]);
    return;
  }
  try {
    const tokenNode = await alipay.exchangeAuthCode(code);
    // 新版应用可能启用 openid 配置，授权接口返回 open_id 而不是 user_id
    const alipayUserId = tokenNode.user_id || tokenNode.open_id;
    if (!alipayUserId) throw new Error('no_user_id');
    let nickname = '';
    let avatar = '';
    try {
      const info = await alipay.getUserInfo(tokenNode.access_token);
      nickname = info.nick_name || '';
      avatar = info.avatar || '';
    } catch (err) { /* 昵称拿不到不影响登录 */ }
    const user = await db.upsertUser(alipayUserId, nickname, avatar);
    const session = await auth.issueSession(user.id);
    const next = auth.safeNext(parseCookies(req)[NEXT_COOKIE]);
    redirect(res, next, [session.cookie, clearCookie('pn_state'), clearCookie(NEXT_COOKIE)]);
  } catch (err) {
    redirect(res, '/?auth=fail', [clearCookie('pn_state'), clearCookie(NEXT_COOKIE)]);
  }
}

async function handleLogout(req, res) {
  const session = await auth.readSession(req);
  if (session) {
    if (!auth.verifyCsrf(req, session)) return httpError(res, 403, 'CSRF');
    try { await db.revokeSession(session.sessionId); } catch (err) { /* 忽略 */ }
  }
  sendJSON(res, 200, { ok: true }, { 'Set-Cookie': auth.clearSessionCookie() });
}

async function handleMe(req, res) {
  const plan = { unlocked: false, aiUsed: 0, aiLimit: AI_QUOTA };
  if (!db.isReady()) {
    return sendJSON(res, 200, { ok: true, degraded: true, user: null, plan: plan, csrfToken: '' });
  }
  const session = await auth.readSession(req);
  if (!session) {
    return sendJSON(res, 200, { ok: true, degraded: false, user: null, plan: plan, csrfToken: '' });
  }
  const current = await db.getPlan(session.user.id, PRODUCT, AI_QUOTA);
  sendJSON(res, 200, {
    ok: true,
    degraded: false,
    user: {
      id: String(session.user.id).slice(0, 8),
      nickname: session.user.nickname || '',
      avatar: session.user.avatar || ''
    },
    plan: current,
    csrfToken: session.csrfToken
  });
}

async function handleCreateOrder(req, res) {
  if (!db.isReady() || !alipay.isConfigured() || !PUBLIC_BASE) return httpError(res, 503, 'PAY_UNAVAILABLE');
  const session = await auth.requireUser(req, res);
  if (!session) return;
  if (!auth.verifyCsrf(req, session)) return httpError(res, 403, 'CSRF');
  if (!(await auth.rateLimit('order:' + session.user.id, 10, 3600))) return httpError(res, 429, 'RATE_LIMITED');

  const plan = await db.getPlan(session.user.id, PRODUCT, AI_QUOTA);
  if (plan.unlocked) return httpError(res, 409, 'ORDER_EXISTS');

  let payload = {};
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch (err) {
    payload = {};
  }
  if (payload.product && payload.product !== PRODUCT) return httpError(res, 400, 'UNKNOWN_PRODUCT');

  // 连续点击时复用最近 10 分钟内未支付的订单，避免生成一堆重复订单
  const open = await db.findOpenOrder(session.user.id, PRODUCT, 10);
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const outTradeNo = open ? open.out_trade_no : ('PN' + stamp + crypto.randomBytes(4).toString('hex'));
  if (!open) await db.createOrder(outTradeNo, session.user.id, PRODUCT, PRICE_CENTS);

  const payUrl = alipay.buildPagePayUrl({
    outTradeNo: outTradeNo,
    amountCents: PRICE_CENTS,
    subject: '给痛苦一个名字 · 完整练习与 AI 对话',
    returnUrl: PUBLIC_BASE + '/api/pay/return?no=' + encodeURIComponent(outTradeNo)
  });
  sendJSON(res, 200, { ok: true, outTradeNo: outTradeNo, payUrl: payUrl, priceCents: PRICE_CENTS });
}

async function handleOrderStatus(req, res, outTradeNo) {
  if (!db.isReady()) return httpError(res, 503, 'SERVICE_DEGRADED');
  const session = await auth.requireUser(req, res);
  if (!session) return;

  const order = await db.findOrder(outTradeNo);
  if (!order || order.user_id !== session.user.id) return httpError(res, 404, 'ORDER_NOT_FOUND');

  let paid = order.status === 'paid';
  if (!paid && alipay.isConfigured()) {
    try {
      const node = await alipay.queryTrade(outTradeNo);
      const status = node.trade_status;
      if (status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED') {
        const paidCents = Math.round(Number(node.total_amount) * 100);
        if (paidCents === order.amount_cents) {
          const settled = await db.settleOrder(outTradeNo, node.trade_no || '', {
            source: 'query',
            trade_status: status
          });
          paid = !!settled.ok;
        }
      }
    } catch (err) { /* 查询失败时保持未支付，前端继续轮询 */ }
  }
  sendJSON(res, 200, { ok: true, status: paid ? 'paid' : order.status });
}

async function handleNotify(req, res) {
  if (!db.isReady()) return sendText(res, 200, 'failure');
  let raw = '';
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendText(res, 200, 'failure');
  }
  const params = alipay.parseNotify(raw);
  const checked = alipay.checkNotify(params);
  if (!checked.ok) {
    console.warn('[pay] notify rejected:', checked.reason);
    return sendText(res, 200, 'failure');
  }
  const order = await db.findOrder(params.out_trade_no || '');
  if (!order) return sendText(res, 200, 'failure');
  if (Math.round(Number(params.total_amount) * 100) !== order.amount_cents) {
    return sendText(res, 200, 'failure');
  }
  const settled = await db.settleOrder(params.out_trade_no, params.trade_no, params);
  sendText(res, 200, settled.ok ? 'success' : 'failure');
}

function handlePayReturn(res, url) {
  const no = url.searchParams.get('no') || '';
  redirect(res, '/?pay=return' + (no ? '&no=' + encodeURIComponent(no) : ''));
}

async function handlePractices(req, res, url) {
  if (!db.isReady()) return httpError(res, 503, 'SERVICE_DEGRADED');
  const session = await auth.requireUser(req, res);
  if (!session) return;
  if (!(await auth.rateLimit('practices:' + session.user.id, 240, 3600))) return httpError(res, 429, 'RATE_LIMITED');

  const plan = await db.getPlan(session.user.id, PRODUCT, AI_QUOTA);
  if (!plan.unlocked) return httpError(res, 403, 'ENTITLEMENT_REQUIRED');

  const lib = loadLibrary();
  const concept = findConcept(lib, url.searchParams.get('conceptId') || '');
  if (!concept) return httpError(res, 404, 'CONCEPT_NOT_FOUND');

  const all = (lib && lib.directions) || {};
  const ids = Array.isArray(concept.directions) ? concept.directions : [];
  const directions = ids.map(function (id) { return all[id]; }).filter(Boolean);
  sendJSON(res, 200, { ok: true, directions: directions, aiUsed: plan.aiUsed, aiLimit: AI_QUOTA });
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || '').split('?')[0];

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end();
    return;
  }

  if (pathname === '/api/health') {
    const lib = loadLibrary();
    sendJSON(res, 200, {
      ok: true,
      configured: !!API_KEY,
      model: MODEL,
      account: db.status(),
      pay: alipay.configSummary(),
      library: lib
        ? { source: LIBRARY_REL, total: (lib.concepts || []).length, usable: usableConcepts(lib).length }
        : { source: LIBRARY_REL, missing: true }
    });
    return;
  }

  if (pathname === '/api/auth/alipay/start') {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleAuthStart(req, res, new URL(req.url, 'http://localhost'));
    return;
  }

  if (pathname === '/api/auth/alipay/callback') {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleAuthCallback(req, res, new URL(req.url, 'http://localhost'));
    return;
  }

  if (pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleLogout(req, res);
    return;
  }

  if (pathname === '/api/me') {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleMe(req, res);
    return;
  }

  if (pathname === '/api/orders') {
    if (req.method !== 'POST') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleCreateOrder(req, res);
    return;
  }

  if (pathname.indexOf('/api/orders/') === 0) {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleOrderStatus(req, res, decodeURIComponent(pathname.slice('/api/orders/'.length)));
    return;
  }

  if (pathname === '/api/pay/notify') {
    if (req.method !== 'POST') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handleNotify(req, res);
    return;
  }

  if (pathname === '/api/pay/return') {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    handlePayReturn(res, new URL(req.url, 'http://localhost'));
    return;
  }

  if (pathname === '/api/practices') {
    if (req.method !== 'GET') return httpError(res, 405, 'METHOD_NOT_ALLOWED');
    await handlePractices(req, res, new URL(req.url, 'http://localhost'));
    return;
  }

  if (pathname === '/api/concepts/stats') {
    if (req.method !== 'GET') {
      sendJSON(res, 405, { ok: false, error: '只支持 GET' });
      return;
    }
    handleLibraryStats(res);
    return;
  }

  if (pathname === '/api/identify') {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { ok: false, error: '只支持 POST' });
      return;
    }
    await handleIdentify(req, res);
    return;
  }

  if (pathname === '/api/report') {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { ok: false, error: '只支持 POST' });
      return;
    }
    await handleReport(req, res);
    return;
  }

  if (pathname === '/api/interpret') {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { ok: false, error: '只支持 POST' });
      return;
    }
    await handleInterpret(req, res);
    return;
  }

  if (pathname === '/api/chat') {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { error: '只支持 POST' });
      return;
    }
    await handleChat(req, res);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end('Method Not Allowed');
    return;
  }

  await handleStatic(req, res);
});

db.init(DB_URL).then(function (ok) {
  if (ok) {
    console.log('  账号：PostgreSQL 已连接，支付与权益可用');
  } else {
    console.log('  账号：数据库未连接（' + (db.status().error || '未配置 db.url') + '），按免费模式运行');
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  给痛苦一个名字 · 服务已启动');
  console.log('  ' + (HOST === '0.0.0.0' ? '监听 0.0.0.0' : 'http://127.0.0.1') + ':' + PORT);
  console.log('  模型：' + MODEL + (API_KEY ? '（已配置，走真实模型）' : '（未配置 Key，使用本地规则引擎）'));
  if (!API_KEY) {
    console.log('  启用模型：$env:LLM_API_KEY="你的 Key"; node server.mjs');
  }
  console.log('');
});
