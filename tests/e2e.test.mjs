// 브라우저 시연·계정 테스트 (Chrome + playwright-core)
// - 폴더를 GitHub Pages처럼 /last-dance/ 하위 경로로 띄우고 실제 index.html을 조작합니다.
// - 계정 기능은 가짜 Supabase 클라이언트 → PGlite(실제 schema.sql)로 연결해 RLS·집계 함수를 그대로 탑니다.
// - 마지막에 jsDelivr의 실제 supabase-js(SRI 무결성 검사 포함)를 불러와 카카오 로그인 요청 주소를 확인합니다.
// 실행: node e2e.test.mjs   (Chrome 경로가 다르면 CHROME_PATH 환경 변수로 지정)
import http from 'node:http';
import zlib from 'node:zlib';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createSupabaseSim } from './lib/supabase-sim.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const CHROME = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome'
].find(p => existsSync(p));
const SUB = '/last-dance/';
const MOCK_URL = 'https://mock-project.supabase.test';

/* ---------- 결과 기록 ---------- */
let pass = 0, fail = 0;
const failures = [];
function match(actual, expected) {
  if (expected instanceof RegExp) return expected.test(String(actual ?? ''));
  return JSON.stringify(actual) === JSON.stringify(expected);
}
function check(name, actual, expected) {
  if (match(actual, expected)) { pass++; console.log(`  ✔ ${name}${typeof actual === 'string' && actual.length < 80 ? ' → ' + actual : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✘ ${name}: 기대 ${expected instanceof RegExp ? expected : JSON.stringify(expected)}, 실제 ${JSON.stringify(actual)}`); }
}
function section(t) { console.log(`\n■ ${t}`); }
async function textOf(page, sel) {
  try { return ((await page.locator(sel).first().textContent({ timeout: 1500 })) || '').replace(/\s+/g, ' ').trim(); } catch { return null; }
}
async function expectText(page, sel, expected, name, timeout = 6000) {
  const end = Date.now() + timeout;
  let actual = null;
  while (Date.now() < end) {
    actual = await textOf(page, sel);
    if (match(actual, expected)) break;
    await page.waitForTimeout(120);
  }
  check(name, actual, expected);
}
async function expectEval(page, fn, arg, expected, name, timeout = 6000) {
  const end = Date.now() + timeout;
  let actual = null;
  while (Date.now() < end) {
    try { actual = await page.evaluate(fn, arg); } catch (e) { actual = 'ERR ' + e.message; }
    if (match(actual, expected)) break;
    await page.waitForTimeout(120);
  }
  check(name, actual, expected);
}
async function nav(page, hash) {
  await page.evaluate(h => { location.hash = h; }, hash);
  await page.waitForFunction(h => location.hash === h, hash);
  await page.waitForTimeout(50);
}
async function toastHas(page, re, name) { await expectText(page, '#toasts', re, name); }
async function waitUntil(page, fn, arg, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await page.evaluate(fn, arg)) return true; } catch { /* 페이지 이동 중 */ }
    await page.waitForTimeout(100);
  }
  throw new Error('시간 초과: ' + fn.toString().slice(0, 100));
}
/* 엑셀이 저장한 것처럼 압축(deflate)하고 공유 문자열(sharedStrings)을 쓴 .xlsx 만들기 */
function excelLikeXlsx(rows) {
  const strings = [], idx = new Map();
  const si = v => { if (!idx.has(v)) { idx.set(v, strings.length); strings.push(v); } return idx.get(v); };
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const col = i => String.fromCharCode(65 + i);
  const sheet = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((v, ci) => typeof v === 'number' ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : v === '' ? '' : `<c r="${col(ci)}${ri + 1}" t="s"><v>${si(v)}</v></c>`).join('') + '</row>').join('') +
    '</sheetData></worksheet>';
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="메뉴 원가" sheetId="1" r:id="rId1"/><sheet name="재료" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>메뉴</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': sheet
  };
  files['xl/sharedStrings.xml'] = '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' + strings.map(v => `<si><r><t>${esc(v.slice(0, 1))}</t></r><r><t>${esc(v.slice(1))}</t></r></si>`).join('') + '</sst>';
  const local = [], central = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name), raw = Buffer.from(text), data = zlib.deflateRawSync(raw), crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    local.push(lh, nb, data);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, end]);
}
const pageErrors = [];
function watch(page, label) {
  page.on('pageerror', e => pageErrors.push(`[${label}] ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') pageErrors.push(`[${label}] console.error: ${m.text()}`); });
  page.on('dialog', d => d.accept().catch(() => {}));
}

/* ---------- GitHub Pages처럼 하위 경로로 제공 ---------- */
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === SUB.slice(0, -1)) { res.writeHead(301, { location: SUB }); return res.end(); }
  if (u.pathname === SUB || u.pathname === SUB + 'index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    // 실제 Supabase 설정값은 비우고 제공: A는 '설정 전' 상태로, B는 __LW_CONFIG__로 가짜 백엔드에 연결
    const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8')
      .replace(/SUPABASE_URL: '[^']*'/, "SUPABASE_URL: ''")
      .replace(/SUPABASE_ANON_KEY: '[^']*'/, "SUPABASE_ANON_KEY: ''");
    return res.end(html);
  }
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const BASE = ORIGIN + SUB;

if (!CHROME) { console.log('Chrome을 찾지 못했어요. CHROME_PATH 환경 변수로 chrome.exe 경로를 알려 주세요.'); process.exit(2); }
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--lang=ko-KR'] });
const ctxOpts = { viewport: { width: 390, height: 844 }, locale: 'ko-KR', deviceScaleFactor: 1 };

/* 메뉴 상세의 '더 자세히 보기'(판매가 나눠 보기·옵션·한 달 판매량)는 처음엔 접혀 있음.
   그 안을 다루는 기존 테스트를 위해 펼쳐 둔 상태로 시작하고, 접힌 기본값은 A16에서 따로 확인 */
const openMenuMore = () => { try { if (localStorage.getItem('lw.menuMore') === null) localStorage.setItem('lw.menuMore', '1'); } catch (e) {} };

try {
  /* =====================================================================
     A. 예시 가게 시연 경로 (백엔드 설정 없음)
     ===================================================================== */
  const demoCtx = await browser.newContext({ ...ctxOpts, permissions: ['clipboard-read', 'clipboard-write'] });
  demoCtx.setDefaultTimeout(10000);
  await demoCtx.addInitScript(openMenuMore);
  const page = await demoCtx.newPage();
  watch(page, '예시');

  section('A1. 첫 화면: 업종 고르기 → 그 업종의 예시 가게');
  await page.goto(BASE);
  await expectText(page, '#main h1', '어떤 가게를 하세요?', '첫 화면은 업종 고르기 (안내 카드 넘기기 없음)');
  check('업종 7개', await page.$$eval('#ind-pick .ind-tile b', els => els.map(e => e.textContent)), ['분식', '양식·카츠', '주점', '카페', '베이커리', '고기집', '기타']);
  check('내 가게 시작하기 버튼', await page.getByRole('button', { name: '내 가게 시작하기 (카카오 로그인)' }).isVisible(), true);
  check('본문 글자 크기 18px', await page.evaluate(() => getComputedStyle(document.body).fontSize), '18px');
  check('업종 버튼 높이 52px 이상', (await page.locator('#pick-katsu').boundingBox()).height >= 52, true);
  await page.click('#pick-bunsik');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-gimbap');
  await expectText(page, '#v-price', '4,000원', '분식 → 바로 예시 분식집 김밥');
  await expectText(page, '#v-cost', '1,317원', '김밥 재료비 1,167원 + 기본 반찬·물티슈 150원');
  await nav(page, '#/demo/home');
  await expectText(page, '#main h1', '예시 분식집', '예시 분식집 홈');
  check('분식 홈 큰 카드 4개 (메뉴 비교를 앞으로)', await page.$$eval('#home-grid .hc-title', els => els.map(e => e.textContent)), ['메뉴 원가', '손익분기점', '재료 관리', '메뉴 비교']);
  await nav(page, '#/welcome');
  check('고른 업종 표시', await page.getAttribute('#pick-bunsik', 'aria-pressed'), 'true');
  await page.click('#pick-katsu');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-roskatsu');
  check('로그인 없이 로스카츠 상세로 바로 이동 (하위 경로 유지)', new URL(page.url()).pathname + new URL(page.url()).hash, SUB + '#/demo/menu/demo-roskatsu');

  section('A2. 로스카츠 한 그릇');
  await expectText(page, '#v-price', '8,000원', '판매가');
  await expectText(page, '#v-cost', '4,480원', '한 그릇 재료비');
  await expectText(page, '#v-rate', '56%', '원가율 (계산값, 고정 아님)');
  await expectText(page, '#v-margin', '3,520원', '재료비를 빼고 남는 금액');
  await expectText(page, '#rate-sentence', '100원 팔면 약 56원이 재료비예요', '원가율 문장');
  check('남는 금액 옆 안내', await textOf(page, '.tile-note'), '여기서 월세와 인건비 등을 더 지출해요');
  check('시연용 예시 표시 (재료별 금액 안 작은 글씨)', await textOf(page, '#demo-ros-note'), /시연용 예시예요[\s\S]*약 56%/);
  check('핵심 숫자가 안내 상자보다 위', await page.evaluate(() => { const t = document.querySelector('.tiles'), n = document.querySelector('#main .notice, #main .mode-banner'); return !n || !!(t.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING); }), true);
  const lineVals = await page.$$eval('[data-line-cost]', els => els.map(e => Number(e.firstChild.textContent.replace(/[^0-9.]/g, ''))));
  check('재료별 금액 11줄', lineVals.length, 11);
  check('재료별 금액을 모두 더하면 4,480원', lineVals.reduce((a, b) => a + b, 0), 4480);
  await expectText(page, '#v-sum', '4,480원', '합계 줄');
  check('등심 150g → 1,800원', (await textOf(page, '[data-line-cost="d-loin"]')).startsWith('1,800원'), true);
  check('도넛 차트 + 숫자 범례', await page.locator('svg.donut[role="img"]').count() === 1 && /재료비\s*4,480원/.test(await textOf(page, '.legend')), true);
  await expectText(page, '#cmp-sentence', '내 목표 35%보다 21%p 높아요', '목표 비교(기본 35%)');
  check('상태 배지에 글자 표시(색만이 아님)', await textOf(page, '#cmp-body .badge-higher'), /높아요/);

  section('A3. 판매가 바꾸면 원가율·문장 다시 계산');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await page.fill('#pf-price', '10000');
  await expectText(page, '#pf-preview', /원가율 44\.8%/, '시트 안 미리보기');
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expectText(page, '#v-rate', '44.8%', '10,000원 → 원가율 44.8%');
  await expectText(page, '#v-margin', '5,520원', '10,000원 → 남는 금액 5,520원');
  await expectText(page, '#rate-sentence', '100원 팔면 약 45원이 재료비예요', '문장도 다시 계산');
  await page.reload();
  await expectText(page, '#v-price', '10,000원', '새로고침해도 예시 수정값 유지(이 기기 저장)');
  check('하위 경로에서 새로고침 후 같은 화면', new URL(page.url()).pathname + new URL(page.url()).hash, SUB + '#/demo/menu/demo-roskatsu');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await page.fill('#pf-price', '8000');
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expectText(page, '#v-rate', '56%', '8,000원으로 되돌림');

  section('A4. 다른 가게 평균과 비교 (시연용 가상 자료)');
  await page.click('#peer-switch');
  await expectText(page, '#cmp-sentence', '다른 가게 돈카츠류 평균 50%보다 6%p 높아요', '소분류 비교 문장');
  await expectText(page, '#cmp-body .badge-info', '다른 가게 3곳 평균과 비교', '가게 수 표시(여러 곳)');
  check('시연용 가상 자료라고 표시', await textOf(page, '#cmp-body'), /시연용 가상 비교 자료/);
  await page.getByRole('button', { name: '일식 전체로 비교하기' }).click();
  await expectText(page, '#cmp-sentence', '다른 가게 일식 전체 평균 47.5%보다 8.5%p 높아요', '대분류로 넓힌 문장');
  await page.selectOption('#menu-switch', 'demo-udon');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-udon');
  await expectText(page, '#cmp-body', /아직 비교할 가게가 없어요/, '0곳: 아직 비교할 가게가 없어요');
  check('0곳일 때 넓히기 버튼', await page.getByRole('button', { name: '일식 전체로 비교하기' }).isVisible(), true);
  await page.getByRole('button', { name: '일식 전체로 비교하기' }).click();
  await expectText(page, '#cmp-sentence', '다른 가게 일식 전체 평균 47.5%보다 17%p 낮아요', '미니 우동 30.5% → 일식 전체와 비교');
  check('낮음 배지', await textOf(page, '#cmp-body .badge-lower'), /낮아요/);
  await page.selectOption('#menu-switch', 'demo-naengmyeon');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-naengmyeon');
  await expectText(page, '#peer-few', /아직 1곳이라 평균을 보여 드릴 수 없어요[\s\S]*3곳 이상/, '1곳이면 평균 숨김 (한 가게 원가율 보호)');
  check('1곳일 때 그 가게 원가율 노출 없음', /28%/.test(await textOf(page, '#cmp-body')), false);
  await page.click('#peer-switch');
  await expectText(page, '#cmp-sentence', '내 목표 35%보다 8.9%p 낮아요', '스위치 끄면 다시 목표와 비교');

  section('A5. 메뉴 비교 막대 차트');
  await nav(page, '#/demo/compare');
  await expectText(page, '#ch-rate', '원가율 (%)', '원가율 막대 차트');
  check('원가율 막대 4개(완성 메뉴 전부)', await page.locator('section[aria-labelledby="ch-rate"] .bar-row').count(), 4);
  check('남는 금액 막대 4개', await page.locator('section[aria-labelledby="ch-margin"] .bar-row').count(), 4);
  check('막대 옆 실제 숫자(로스카츠 56%)', await textOf(page, 'section[aria-labelledby="ch-rate"] .bar-row:has-text("로스카츠") .bar-val'), '56%');
  check('막대 옆 실제 숫자(로스카츠 3,520원)', await textOf(page, 'section[aria-labelledby="ch-margin"] .bar-row:has-text("로스카츠") .bar-val'), '3,520원');

  await nav(page, '#/demo/bep');
  await expectText(page, '#bep-daily', '36그릇', '(시연 기본값) 구매처 바꾸기 전 하루 36그릇');
  await expectText(page, '#bep-monthly', '1,060그릇', '(시연 기본값) 한 달 본전 = 올림(고정비 ÷ 남는 금액) = 1,060그릇');
  await expectText(page, '#bep-daily-total', '30일 모두 채우면 1,080그릇', '하루 목표 36 × 30 = 1,080그릇은 따로 표시');

  section('A6. 구매처 가격 비교: 등심');
  await nav(page, '#/demo/menu/demo-roskatsu');
  await page.getByRole('link', { name: '돼지 등심 구매처 가격 비교 ›' }).click();
  await page.waitForFunction(() => location.hash === '#/demo/vendor/d-loin');
  const enc = encodeURIComponent('돼지 등심');
  check('식봄 검색 주소', await page.getAttribute('[data-mall-link="sikbom"]', 'href'), 'https://www.foodspring.co.kr/search/all?key=' + enc);
  check('쿠팡 검색 주소', await page.getAttribute('[data-mall-link="coupang"]', 'href'), 'https://www.coupang.com/np/search?q=' + enc);
  check('네이버쇼핑 검색 주소', await page.getAttribute('[data-mall-link="naver"]', 'href'), 'https://search.shopping.naver.com/search/all?query=' + enc);
  check('새 창으로 열림', await page.getAttribute('[data-mall-link="sikbom"]', 'target'), '_blank');
  await page.fill('#kw-input', '돼지 목살');
  check('검색어 바꾸면 주소도 바뀜', await page.getAttribute('[data-mall-link="sikbom"]', 'href'), 'https://www.foodspring.co.kr/search/all?key=' + encodeURIComponent('돼지 목살'));
  await page.fill('#kw-input', '돼지 등심');
  await page.locator('main button[data-act="copy-keyword"]').last().click();
  await toastHas(page, /검색어를 복사했어요/, '검색어 복사 안내');
  check('클립보드에 검색어', await page.evaluate(() => navigator.clipboard.readText()), '돼지 등심');
  const q1 = page.locator('.quote-item', { hasText: '예시 식자재몰' });
  check('100g당 가격 정규화(1kg 10,000원)', await q1.locator('.qp-val').textContent().then(t => /100g당 1,000원/.test(t)), true);
  check('‘등록한 가격 중 최저’ 표시', await q1.locator('.qp-val').textContent().then(t => /등록한 가격 중 최저/.test(t) && /배송비 제외/.test(t)), true);
  check('2kg 23,000원 → 100g당 1,150원', await page.locator('.quote-item', { hasText: '예시 정육점' }).locator('.qp-val').textContent().then(t => /100g당 1,150원/.test(t) && !/최저/.test(t)), true);
  await page.locator('label:has(#q-dq-1)').click();
  await expectText(page, '#v-saving', '월 75,000원 절약', '미리보기: 월 75,000원 절약');
  check('미리보기: 한 그릇 등심 1,800원 → 1,500원', await textOf(page, '#quote-preview'), /한 그릇 돼지 등심 비용 1,800원 → 1,500원/);
  check('미리보기 중에는 재료 가격 그대로(12,000원)', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.id === 'd-loin').price), 12000);
  await nav(page, '#/demo/menu/demo-roskatsu');
  check('미리보기 중 메뉴 상세의 등심은 1,800원 그대로', (await textOf(page, '[data-line-cost="d-loin"]')).startsWith('1,800원'), true);
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#/demo/vendor/d-loin');
  await page.locator('label:has(#q-dq-2)').click();
  await expectText(page, '#v-saving', '월 18,750원 절약', '다른 후보(2kg 23,000원) → 월 18,750원');
  await page.locator('label:has(#q-dq-1)').click();
  await expectText(page, '#v-saving', '월 75,000원 절약', '다시 1kg 10,000원 선택');
  await page.getByRole('button', { name: '새 가격 적용' }).click();
  await toastHas(page, /로스카츠의 돼지 등심 비용 1,800원 → 1,500원/, '적용 안내');
  await expectText(page, 'section[aria-labelledby="cur-h"]', /100g당 1,000원\s*추정가/, '적용 후 지금 가격 100g당 1,000원 · 추정가 유지');
  await nav(page, '#/demo/menu/demo-roskatsu');
  check('적용 후 등심 1,500원', (await textOf(page, '[data-line-cost="d-loin"]')).startsWith('1,500원'), true);
  await expectText(page, '#v-cost', '4,180원', '적용 후 한 그릇 재료비 4,180원');
  await expectText(page, '#v-rate', '52.3%', '적용 후 원가율 52.3%');
  await nav(page, '#/demo/bep');
  await expectText(page, '#bep-daily', '33그릇', '적용 후 손익분기점 하루 33그릇');

  section('A7. 판매량 일부만 있을 때·비쌀 때·판매량 없을 때');
  /* 예시의 물냉면은 판매량(월 150그릇)이 있어서, 여기부터는 ‘판매량을 아직 안 적은 메뉴’로 바꿔 확인 */
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.menus.find(m => m.id === 'demo-naengmyeon').monthlySales = null; });
  async function addQuote(ingId, vendor, size, count, price) {
    await nav(page, '#/demo/vendor/' + ingId);
    await page.getByRole('button', { name: '가격 기록하기' }).click();
    await page.selectOption('#qf-vendor', vendor);
    await page.fill('#qf-size', String(size));
    await page.fill('#qf-count', String(count));
    await page.fill('#qf-price', String(price));
    await page.locator('#quote-form button[type="submit"]').click();
    await page.waitForSelector('#quote-preview');
  }
  await addQuote('d-egg', '쿠팡', 30, 1, 7500);
  await expectText(page, '#v-saving', '월 24,500원 절약', '계란 30개 7,500원 → 월 24,500원');
  check('판매량 있는 메뉴만 합산했다고 표시', await textOf(page, '#quote-preview'), /판매량을 입력한 로스카츠, 히레카츠만 합계에 넣었어요\. 판매량 입력 필요: 물냉면/);
  await addQuote('d-tender', '정육점·도매 거래처', 1, 1, 15000);
  await expectText(page, '#v-saving', '월 33,600원 증가', '더 비싼 후보 → 월 33,600원 증가');
  await addQuote('d-noodle', '식봄', 2, 1, 5000);
  await expectText(page, '#v-saving', '판매량 입력 필요', '판매량 모르면 ‘판매량 입력 필요’');
  await page.locator('#quote-preview [data-act="goto-sales"]').click();
  await page.waitForFunction(() => location.hash.indexOf('#/demo/menu/demo-naengmyeon') === 0);
  await expectEval(page, () => document.activeElement && document.activeElement.id, null, 'sales-input', '판매량 칸으로 바로 이동');
  await page.fill('#sales-input', '300');
  await expectText(page, '#sales-result', '월 300그릇', '월 판매량 입력');
  await page.locator('label:has(input[name="salesMode"][value="daily"])').click();
  await page.fill('#sales-input', '12');
  await expectText(page, '#sales-result', '하루 12그릇 × 영업일 30일 = 월 360그릇', '하루 판매량 × 영업일');
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#/demo/vendor/d-noodle');
  await expectText(page, '#v-saving', '월 36,000원 절약', '냉면 사리 (3−2.5)원 × 200g × 360그릇');

  section('A8. 공유 재료 삭제 전 영향 메뉴 안내');
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '계란 삭제' }).click();
  await expectText(page, '.sheet', /이 재료를 쓰는 메뉴 3개/, '영향 메뉴 수');
  check('영향 메뉴 이름', await textOf(page, '.sheet'), /로스카츠.*히레카츠.*물냉면/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('Esc로 닫으면 삭제 안 됨', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.some(i => i.id === 'd-egg')), true);

  section('A9. 손익분기점 (한 메뉴): 고정비 300만 원, 남는 금액 5,000원, 25일');
  await nav(page, '#/demo/menu/demo-roskatsu');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await page.fill('#pf-price', '9180');
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expectText(page, '#v-margin', '5,000원', '로스카츠 남는 금액 5,000원 (9,180 − 4,180)');
  await nav(page, '#/demo/menu/demo-naengmyeon');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await page.fill('#pf-price', '5350');
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expectText(page, '#v-margin', '3,000원', '물냉면 남는 금액 3,000원 (5,350 − 2,350)');
  await nav(page, '#/demo/bep');
  await expectText(page, 'h1', '하루에 몇 그릇 팔아야 본전일까요?', '손익분기점 제목');
  await page.fill('#fc-fc-rent', '3000000');
  for (const id of ['fc-power', 'fc-water', 'fc-labor', 'fc-etc']) await page.fill('#fc-' + id, '');
  await expectText(page, '#fixed-total', /3,000,000원.*300만 원/, '고정비 합계 300만 원');
  await page.fill('#days-input', '25');
  await page.selectOption('#bep-menu', 'demo-roskatsu');
  await expectText(page, '#bep-monthly', '600그릇', '한 달 600그릇');
  await expectText(page, '#bep-daily', '24그릇', '하루 24그릇');
  check('결과 기준 표시: 어떤 메뉴 기준인지 + 입력한 값 기준', [await textOf(page, '#bep-basis'), await textOf(page, '#bep-result .badge-same')], ['로스카츠 기준', '입력한 재료비와 고정비 기준']);
  await page.fill('#days-input', '32');
  await expectText(page, '#bep-result', /1~31일 사이로 적으면 계산해요/, '영업일 32 → 오류 안내');
  check('입력 칸 오류 메시지', await textOf(page, '#err-days-input'), '영업일수는 1~31 사이의 정수로 적어 주세요');
  await page.fill('#days-input', '25');
  await expectText(page, '#bep-daily', '24그릇', '25일로 되돌림');

  section('A10. 손익분기점 (여러 메뉴 6:4)');
  await page.getByRole('button', { name: '여러 메뉴로 계산하기' }).click();
  await page.fill('#ratio-text', '1:1');
  await page.getByRole('button', { name: '적용', exact: true }).click();
  await expectText(page, '#bep-margin-value', '4,000원', '1:1 → 평균 4,000원');
  await page.fill('#ratio-text', '6:4');
  await page.getByRole('button', { name: '적용', exact: true }).click();
  await expectText(page, '#bep-margin-value', '4,200원', '6:4 → 평균 남는 금액 4,200원');
  await expectText(page, '#bep-monthly', '715그릇', '한 달 본전 = 올림(714.3) = 715그릇 (하루 29 × 25 = 725는 따로)');
  await expectText(page, '#bep-daily', '29그릇', '하루 29그릇');
  check('비율 합으로 나눈 비중 60%', await textOf(page, '#share-demo-roskatsu'), '60%');
  await page.reload();
  await expectText(page, '#bep-daily', '29그릇', '새로고침 후에도 유지');

  section('A11. 남는 금액 0원 이하이면 이유 설명');
  await page.getByRole('button', { name: '대표 메뉴 하나로 계산하기' }).click();
  await nav(page, '#/demo/menu/demo-roskatsu');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await page.fill('#pf-price', '4000');
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
  await expectText(page, '#v-margin', '−180원', '음수 남는 금액도 그대로 표시');
  await expectText(page, '#v-rate', '104.5%', '100% 넘는 원가율도 그대로 표시');
  await expectText(page, '#rate-sentence', /지금은 팔수록 손해예요/, '손해 문장');
  await nav(page, '#/demo/bep');
  await expectText(page, '#bep-result', /지금 조건에서는 고정비를 채울 수 없어요.*180원 더 들어요/, '고정비를 못 채우는 이유');

  section('A12. 홈 · 전광판 · 예시 초기화');
  await nav(page, '#/demo/home');
  check('홈 큰 카드(양식·카츠) 4개', await page.$$eval('#home-grid .hc-title', els => els.map(e => e.textContent)), ['메뉴 원가', '손익분기점', '재료 관리', '구매처 가격 비교']);
  check('나머지 기능은 더보기에 (처음엔 접힘)', [await page.evaluate(() => document.querySelector('#home-more').open), await page.$$eval('#home-more [data-more]', els => els.map(e => e.dataset.more))],
    [false, ['compare', 'made', 'prices', 'common', 'history', 'sets', 'fees', 'share', 'settings']]);
  const tip1 = await textOf(page, '#ticker-text');
  check('전광판 팁 표시', (tip1 || '').length > 5, true);
  await page.click('#tick-pause');
  check('멈춤 버튼', await page.getAttribute('#tick-pause', 'aria-pressed'), 'true');
  await page.getByRole('button', { name: '다음 팁' }).click();
  check('다음 팁으로 넘김', (await textOf(page, '#ticker-text')) !== tip1, true);
  check('전광판 간격 15~20초', /var TICK_MS = (1[5-9]|20)000;/.test(readFileSync(path.join(ROOT, 'index.html'), 'utf8')), true);
  await nav(page, '#/demo/settings');
  await page.getByRole('button', { name: '예시 가게 처음 상태로 되돌리기' }).click();
  await page.click('.sheet [data-act="confirm-yes"]');
  await nav(page, '#/demo/menu/demo-roskatsu');
  await expectText(page, '#v-cost', '4,480원', '예시 초기화 → 4,480원');

  section('A12-1. 추천 판매가 (목표 원가율 35%)');
  await expectText(page, '#suggest-price', /12,800원.*이상.*지금보다 4,800원 더/, '4,480원 ÷ 35% = 12,800원 추천');
  await page.getByRole('button', { name: '12,800원으로 바꾸기' }).click();
  await expectText(page, '#v-price', '12,800원', '추천가 적용 → 판매가 12,800원');
  await expectText(page, '#v-rate', '35%', '추천가 적용 → 원가율 35%');
  await expectText(page, '#suggest-price', /지키고 있어요/, '적용 뒤에는 목표를 지킨다고 안내');
  await page.locator('#toasts').getByRole('button', { name: '되돌리기' }).click();
  await expectText(page, '#v-price', '8,000원', '되돌리기 → 8,000원');
  await page.getByRole('button', { name: '판매가 바꾸기' }).click();
  await expectText(page, '#pf-preview', /추천 판매가: 12,800원 이상/, '판매가 바꾸기 시트에도 추천가');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  section('A12-2. 홈에서 확인할 메뉴');
  await nav(page, '#/demo/home');
  await expectText(page, '#home-alerts', /확인할 메뉴 \d+개/, '확인할 메뉴 카드');
  check('목표를 넘은 로스카츠가 보임', await textOf(page, '#home-alerts'), /로스카츠[\s\S]*목표 초과[\s\S]*원가율 56%/);
  check('메뉴 원가 카드에는 메뉴 수만 (확인할 메뉴는 위 알림에만)', await textOf(page, '.home-card:has-text("메뉴 원가") .hc-sub'), '메뉴 4개');
  check('손익분기점 카드에 한 달 예상 이익', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /· 한 달 예상 이익 약 −[\d,]+만 원$/);  // 예시는 메뉴 4개 판매량·고정비를 모두 적어 범위 표시 없음
  await page.locator('#home-alerts a', { hasText: '로스카츠' }).click();
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-roskatsu');
  check('누르면 그 메뉴로 이동', true, true);

  section('A12-3. 메뉴 목록 정렬·검색');
  await nav(page, '#/demo/menus');
  await expectText(page, '#menu-count', '메뉴 4개', '메뉴 수');
  await page.selectOption('#menu-sort', 'rate-desc');
  const rates = await page.$$eval('#menu-list .mc-rate b', els => els.map(e => parseFloat(e.textContent)).filter(n => !isNaN(n)));
  check('원가율 높은 순으로 정렬', rates.length >= 2 && rates.every((v, i) => i === 0 || rates[i - 1] >= v), true);
  await page.selectOption('#menu-sort', 'rate-asc');
  const ratesAsc = await page.$$eval('#menu-list .mc-rate b', els => els.map(e => parseFloat(e.textContent)).filter(n => !isNaN(n)));
  check('원가율 낮은 순으로 정렬', ratesAsc.every((v, i) => i === 0 || ratesAsc[i - 1] <= v), true);
  await page.fill('#menu-search', '카츠');
  await expectText(page, '#menu-count', '메뉴 4개 중 2개', '‘카츠’ 검색 → 2개');
  check('검색 결과는 로스카츠·히레카츠', (await page.$$eval('#menu-list .li-title', els => els.map(e => e.textContent))).sort(), ['로스카츠', '히레카츠']);
  check('입력하는 동안 검색 칸 포커스 유지', await page.evaluate(() => document.activeElement && document.activeElement.id), 'menu-search');
  await page.fill('#menu-search', '일식');
  await expectText(page, '#menu-count', '메뉴 4개 중 3개', '분류(일식)로도 찾기');
  await page.fill('#menu-search', '없는메뉴');
  await expectText(page, '#menu-list', /‘없는메뉴’에 맞는 메뉴가 없어요/, '검색 결과 없음 안내');
  await page.fill('#menu-search', '');
  await page.selectOption('#menu-sort', 'order');
  await expectText(page, '#menu-count', '메뉴 4개', '검색 지우면 전체');

  section('A12-4. 한 달 예상 이익');
  await nav(page, '#/demo/bep');
  check('예시(판매량·고정비 모두 있음): 범위 표시 없음', await page.locator('#profit-scope').count(), 0);
  check('예시: 가게 전체 한 달 예상 이익 문장', await textOf(page, '#profit-sentence'), /^한 달에 약 [\d,]+만 원 (남아요|모자라요)$/);
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.menus.find(m => m.id === 'demo-naengmyeon').monthlySales = null; });
  await nav(page, '#/demo/home');
  check('물냉면 판매량을 비우면 홈에 범위', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /입력한 메뉴 기준 한 달 이익 약 −[\d,]+만 원 \(판매량 입력 3\/4개\)$/);
  await nav(page, '#/demo/bep');
  const expProfit = () => page.evaluate(() => {
    const st = window.__LW_DEBUG__.Data.demo, C = window.CostCalc, map = C.indexById(st.ingredients);
    let g = 0;
    for (const m of st.menus) { const k = C.menuCost(m, map), ms = C.monthlySales(m, st.operatingDays); if (k.complete && ms !== null) g += k.margin * ms; }
    return g - st.fixedCosts.reduce((s, f) => s + (Number(f.amount) || 0), 0);
  });
  const fmtSigned = n => (n < 0 ? '−' : '') + Math.round(Math.abs(n)).toLocaleString('ko-KR') + '원';
  const p0 = await expProfit();
  await expectText(page, '#pf-profit', fmtSigned(p0) + ' · 판매량 입력 3/4개', '예상 이익 = Σ(남는 금액 × 월 판매량) − 고정비 · 범위 표시');
  check('일부 메뉴만 들어간 이익은 이름에 범위', await textOf(page, '#profit-sentence'), /^입력한 메뉴에서 한 달에 약 [\d,]+만 원 모자라요$/);
  check('금액 옆에 판매량 입력 3/4개', await textOf(page, '#profit-scope'), /^판매량 입력 3\/4개/);
  await expectText(page, '#pf-fixed', '3,730,000원', '고정비 합계');
  check('판매량 안 적은 물냉면은 빠졌다고 안내', await textOf(page, '#profit-result'), /판매량을 안 적은 메뉴는 빠져 있어요: 물냉면/);
  await page.fill('#fc-fc-rent', '0');
  await expectText(page, '#pf-profit', fmtSigned(p0 + 1200000) + ' · 판매량 입력 3/4개', '고정비를 바꾸면 바로 다시 계산');
  await expectText(page, '#pf-fixed', '2,530,000원', '고정비 합계도 다시 계산');

  section('A12-5. 메뉴 복사해서 새로 만들기');
  await nav(page, '#/demo/menu/demo-roskatsu');
  await page.getByRole('button', { name: '이 메뉴 복사해서 새로 만들기' }).click();
  await page.waitForFunction(() => /^#\/demo\/menu\/[^/]+\/edit$/.test(location.hash) && !location.hash.includes('demo-roskatsu'));
  check('복사본 이름', await page.inputValue('#mf-name'), '로스카츠 복사');
  check('이름 칸에 바로 커서', await page.evaluate(() => document.activeElement && document.activeElement.id), 'mf-name');
  await page.fill('#mf-name', '치즈카츠');
  await page.getByRole('button', { name: '바꾼 내용 저장하기' }).click();
  await expectText(page, 'h1', '치즈카츠', '복사본 저장');
  await expectText(page, '#v-cost', '4,480원', '재료가 그대로 복사됨 → 같은 재료비');
  check('판매량은 비워 둠', await page.inputValue('#sales-input'), '');
  check('원본은 그대로', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.menus.map(m => m.name)), ['로스카츠', '치즈카츠', '히레카츠', '물냉면', '미니 우동']);
  check('줄 id는 새로 만듦', await page.evaluate(() => { const ms = window.__LW_DEBUG__.Data.demo.menus; return ms[1].items.every((it, i) => it.id !== ms[0].items[i].id); }), true);
  await nav(page, '#/demo/settings');
  await page.getByRole('button', { name: '예시 가게 처음 상태로 되돌리기' }).click();
  await page.click('.sheet [data-act="confirm-yes"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  section('A12-6. 공통 비용 (그릇당)');
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '공통 비용 추가' }).click();
  await page.locator('.sheet [data-act="common-preset"]', { hasText: '기본 반찬' }).click();
  check('자주 쓰는 비용 버튼 → 이름 채움', await page.inputValue('#cf-label'), '기본 반찬');
  await page.fill('#cf-amount', '500');
  await page.uncheck('#cm-demo-udon');
  await page.click('#common-form button[type="submit"]');
  await toastHas(page, /기본 반찬.*저장했어요.*메뉴 3개.*500원/, '저장 안내: 고른 메뉴 3개');
  await expectText(page, '#common-list', /기본 반찬 · 500원[\s\S]*메뉴 3개/, '공통 비용 목록');
  const ccId = await page.evaluate(() => window.__LW_DEBUG__.Data.demo.commonCosts[0].id);
  await nav(page, '#/demo/menu/demo-roskatsu');
  await expectText(page, '#v-cost', '4,980원', '로스카츠 재료비 4,480 + 기본 반찬 500 = 4,980원');
  await expectText(page, '#v-common-note', '공통 비용 500원 포함', '재료비 칸에 공통 비용 안내');
  check('재료별 금액 아래 공통 비용 줄', await textOf(page, '#common-lines'), /기본 반찬[\s\S]*500원/);
  await expectText(page, '#v-sum', '4,980원', '합계 줄도 공통 비용 포함');
  check('원가율도 다시 계산 (4,980 ÷ 8,000)', await textOf(page, '#v-rate'), /^62\.\d%$/);
  await page.click('#peer-switch');
  await expectText(page, '#cmp-body', /공통 비용 뺀 재료비 기준/, '다른 가게와는 재료비만으로 비교');
  check('다른 가게 비교의 내 원가율은 56%', await textOf(page, '#cmp-body'), /내 메뉴 원가율\s*56%/);
  await page.click('#peer-switch');
  await nav(page, '#/demo/menu/demo-udon');
  check('뺀 메뉴(미니 우동)에는 안 들어감', await page.locator('#v-common-note').count(), 0);
  await nav(page, '#/demo/menu/demo-udon/edit');
  check('메뉴 수정 화면: 공통 비용 체크 꺼짐', await page.isChecked('#mc-' + ccId), false);
  const udonCost = await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo, C = window.CostCalc; return C.menuCost(st.menus.find(m => m.id === 'demo-udon'), C.indexById(st.ingredients)).cost; });
  await page.check('#mc-' + ccId);
  await expectText(page, '#draft-summary', /공통 비용 500원 포함/, '체크하면 미리 보기에 바로 반영');
  await page.getByRole('button', { name: '바꾼 내용 저장하기' }).click();
  await expectText(page, '#v-cost', Math.round(udonCost + 500).toLocaleString('ko-KR') + '원', '저장하면 미니 우동에도 500원 더함');
  check('메뉴에서 넣으면 빼는 목록에서 지움', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.commonCosts[0].except), []);
  await nav(page, '#/demo/menu/new');
  check('새 메뉴에는 처음부터 체크(앞으로 새 메뉴에도 넣기)', await page.isChecked('#mc-' + ccId), true);
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '기본 반찬 삭제' }).click();
  await page.click('.sheet [data-act="confirm-yes"]');
  await toastHas(page, /공통 비용을 삭제했어요/, '삭제 안내');
  await nav(page, '#/demo/menu/demo-roskatsu');
  await expectText(page, '#v-cost', '4,480원', '삭제하면 원래 재료비');

  section('A12-7. 재료 가격 한꺼번에 고치기');
  await nav(page, '#/demo/ingredients');
  await page.getByRole('link', { name: '가격 한꺼번에 고치기' }).click();
  await page.waitForFunction(() => location.hash === '#/demo/ingredients/prices');
  await page.fill('#bp-d-loin', '13000');
  await expectText(page, '#bulk-preview', /바꿀 재료 1개[\s\S]*돼지 등심 12,000원 → 13,000원[\s\S]*로스카츠[\s\S]*4,480원 → 4,630원[\s\S]*\+150원/, '미리 보기: 등심 +1,000원 → 로스카츠 +150원');
  check('저장 전에는 그대로', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.id === 'd-loin').price), 12000);
  await page.fill('#bp-d-egg', '0');
  await page.getByRole('button', { name: '저장하기', exact: true }).click();
  await toastHas(page, /계란의 가격을 0보다 큰 숫자로/, '잘못 적은 가격은 저장 안 함');
  check('잘못 적은 칸으로 이동', await page.evaluate(() => document.activeElement.id), 'bp-d-egg');
  await page.fill('#bp-d-egg', '9,000');
  await page.getByRole('button', { name: '저장하기', exact: true }).click();
  await page.waitForFunction(() => location.hash === '#/demo/ingredients');
  await toastHas(page, /재료 1개 가격을 바꿨어요. 메뉴 1개의 원가를 다시 계산했어요/, '한 번에 저장');
  check('등심 13,000원 · 실제 구매가로 표시', await page.evaluate(() => { const i = window.__LW_DEBUG__.Data.demo.ingredients.find(x => x.id === 'd-loin'); return [i.price, i.priceKind]; }), [13000, 'actual']);
  check('안 바꾼 계란은 추정가 그대로', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(x => x.id === 'd-egg').priceKind), 'estimate');
  await page.locator('#toasts').getByRole('button', { name: '되돌리기' }).click();
  check('되돌리기 → 12,000원', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(x => x.id === 'd-loin').price), 12000);

  section('A12-8. 효자 메뉴 (한 달에 벌어 주는 돈)');
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.menus.find(m => m.id === 'demo-naengmyeon').monthlySales = null; });
  await nav(page, '#/demo/compare');
  await expectText(page, '#ch-earn', '한 달에 벌어 주는 돈', '효자 메뉴 칸');
  const earnNames = await page.$$eval('#earners .bar-name', els => els.map(e => e.textContent));
  check('벌어 주는 돈 큰 순: 히레카츠(4,360×240) > 로스카츠(3,520×250)', earnNames.slice(0, 2), ['히레카츠', '로스카츠']);
  check('판매량 없는 물냉면은 빠지고 안내', await textOf(page, '#earners'), /판매량을 안 적은 메뉴: 물냉면/);
  const groups = await page.$$eval('#earn-groups [data-group]', els => els.map(e => [e.dataset.group, e.textContent]));
  check('판매량 있는 3개 메뉴가 모두 한 묶음에 들어감', ['로스카츠', '히레카츠', '미니 우동'].every(n => groups.some(g => g[1].includes(n))), true);
  check('효자 메뉴는 히레카츠', (groups.find(g => g[0] === 'star') || [])[1], /히레카츠/);

  section('A12-9. 카카오톡 공유 · 엑셀 내려받기');
  await nav(page, '#/demo/share');
  check('보낼 글 미리 보기', await page.inputValue('#share-text'), /\[예시 돈카츠집\] 메뉴 원가표[\s\S]*• 로스카츠: 판매가 8,000원 · 재료비 4,480원 · 원가율 56% · 재료비 빼고 남는 금액 3,520원/);
  await page.evaluate(() => { window.__shared = null; navigator.share = d => { window.__shared = d; return Promise.resolve(); }; });
  await page.getByRole('button', { name: '원가표 보내기' }).click();
  check('휴대폰: 공유 창(카카오톡 고르기)으로 글 보냄', await page.evaluate(() => window.__shared && window.__shared.text), /로스카츠: 판매가 8,000원/);
  await page.evaluate(() => { Object.defineProperty(navigator, 'share', { value: undefined, configurable: true }); });
  await page.getByRole('button', { name: '원가표 보내기' }).click();
  await toastHas(page, /원가표를 복사했어요. 카카오톡 대화창에 붙여 넣어 주세요/, '컴퓨터: 복사 안내');
  check('클립보드에 원가표', await page.evaluate(() => navigator.clipboard.readText()), /메뉴 원가표[\s\S]*히레카츠/);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '엑셀 파일 내려받기' }).click()]);
  check('파일 이름: 가게 이름_원가표_날짜.xlsx', dl.suggestedFilename(), /^예시 돈카츠집_원가표_\d{4}-\d{2}-\d{2}\.xlsx$/);
  const xbuf = readFileSync(await dl.path());
  check('zip(엑셀) 파일', xbuf.subarray(0, 2).toString(), 'PK');
  const xs = await page.evaluate(b64 => window.__LW_DEBUG__.xlsx.read(Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer), xbuf.toString('base64'));
  check('시트 5개', xs.map(s => s.name), ['메뉴 원가', '메뉴별 재료', '재료', '공통 비용', '고정비']);
  check('메뉴 원가: 로스카츠 줄', xs[0].rows[1].slice(0, 9), ['로스카츠', '일식', '돈카츠류', '8000', '4480', undefined, '56', '35', '3520']);
  check('메뉴 원가: 한 달 남는 금액 3,520 × 250', xs[0].rows[1][10], '880000');
  check('메뉴별 재료: 로스카츠 재료 11줄', xs[1].rows.filter(r => r && r[0] === '로스카츠').length, 11);
  check('재료 시트 제목 줄', xs[2].rows[0].slice(0, 6), ['재료 이름', '산 양', '단위', '포장 수', '산 가격(원)', '가격 종류']);
  check('고정비 시트에 월 영업일수', xs[4].rows.some(r => r && r[0] === '월 영업일수(일)' && r[1] === '30'), true);

  section('A12-10. 엑셀에서 재료 불러오기');
  const xlsxBuf = excelLikeXlsx([
    ['재료 이름', '산 양', '단위', '포장 수', '산 가격(원)', '가격 종류'],
    ['돼지 등심', 1, 'kg', 1, 12500, '실제 구매가'],
    ['새우', 500, 'g', 2, 15000, ''],
    ['양배추', 10, 'kg', 1, 15000, ''],
    ['이상한 재료', 'abc', 'kg', 1, 100, ''],
    ['계란', 30, 'kg', 1, 9000, '']
  ]);
  await page.setInputFiles('#import-file', { name: '재료.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: xlsxBuf });
  await expectText(page, '#import-summary', /새 재료 1개 · 바뀌는 재료 1개 · 그대로 \d+개 · 못 읽은 줄 2개/, '엑셀이 만든(압축된) 파일 읽기 → 미리 보기');
  check('바뀌는 재료: 등심 가격', await textOf(page, '#import-summary'), /돼지 등심: 가격 12,000원 → 12,500원, 실제 구매가로/);
  check('못 읽은 줄 이유', await textOf(page, '#import-summary'), /5번째 줄 이상한 재료: 산 양을[\s\S]*6번째 줄 계란: 메뉴에서 개수 단위로 쓰고 있어서/);
  await page.getByRole('button', { name: '2개 불러오기' }).click();
  await toastHas(page, /재료 1개를 추가하고 1개를 바꿨어요/, '불러오기 완료');
  check('새우 추가 · 등심 12,500원', await page.evaluate(() => { const ii = window.__LW_DEBUG__.Data.demo.ingredients; const s = ii.find(i => i.name === '새우'); return [s && s.packSize, s && s.packCount, ii.find(i => i.id === 'd-loin').price]; }), [500, 2, 12500]);
  await page.locator('#toasts').getByRole('button', { name: '되돌리기' }).click();
  check('되돌리기 → 새우 없음', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.some(i => i.name === '새우')), false);
  await page.setInputFiles('#import-file', { name: '재료.csv', mimeType: 'text/csv', buffer: Buffer.from('﻿재료 이름,산 양,단위,포장 수,산 가격\n"대파, 국산",1,kg,1,"4,500"\n', 'utf8') });
  await expectText(page, '#import-summary', /새 재료 1개[\s\S]*대파, 국산 · 1kg 4,500원/, 'CSV(쉼표·따옴표)도 읽기');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.setInputFiles('#import-file', { name: '옛날.xls', mimeType: 'application/vnd.ms-excel', buffer: Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0, 0, 0, 0]) });
  await toastHas(page, /옛날 엑셀\(\.xls\) 파일은 읽을 수 없어요/, '.xls는 안내');
  await page.setInputFiles('#import-file', { name: '메모.csv', mimeType: 'text/csv', buffer: Buffer.from('아무,글\n1,2\n', 'utf8') });
  await toastHas(page, /‘재료 이름’과 ‘산 가격’ 제목이 있는 줄을 찾지 못했어요/, '제목 줄이 없으면 안내');

  section('A12-11. 인쇄용 원가표');
  await nav(page, '#/demo/print');
  check('메뉴 4개 표', await page.locator('#print-menus tbody tr').count(), 4);
  check('로스카츠 줄', await textOf(page, '#print-menus tbody tr:first-child'), /로스카츠\s*8,000원\s*4,480원\s*56%\s*3,520원/);
  check('메뉴별 재료 표 4개', await page.locator('.print-table.recipe').count(), 4);
  await page.emulateMedia({ media: 'print' });
  check('인쇄할 때 버튼·위 막대 숨김', [await page.locator('[data-act="print"]').isVisible(), await page.locator('.topbar').isVisible()], [false, false]);
  check('인쇄할 때 글자는 검은색', await page.evaluate(() => getComputedStyle(document.querySelector('.print-page h1')).color), 'rgb(0, 0, 0)');
  await page.emulateMedia({ media: 'screen' });
  await nav(page, '#/demo/settings');
  await page.getByRole('button', { name: '예시 가게 처음 상태로 되돌리기' }).click();
  await page.click('.sheet [data-act="confirm-yes"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  section('A12-12. 직접 만든 재료 (소스·육수)');
  await nav(page, '#/demo/ingredients');
  await page.click('#new-made-btn');
  await page.waitForFunction(() => location.hash === '#/demo/ingredients/made/new');
  await page.fill('#md-name', '특제 소스');
  await page.fill('#md-yield', '1');
  await page.selectOption('#md-yield-unit', 'kg');
  const ml1 = await page.$eval('#md-lines .led-ing', el => el.dataset.id);
  await page.selectOption('#md-ing-' + ml1, 'd-sauce');
  await page.fill('#md-qty-' + ml1, '500');
  await page.selectOption('#md-unit-' + ml1, 'g');
  await expectText(page, '#md-cost-' + ml1, '3,000원', '줄마다 금액: 돈카츠 소스 500g = 3,000원');
  await page.click('#md-add');
  const ml2 = await page.$$eval('#md-lines .led-ing', els => els[1].dataset.id);
  await page.selectOption('#md-ing-' + ml2, 'd-miso');
  await page.fill('#md-qty-' + ml2, '300');
  await page.selectOption('#md-unit-' + ml2, 'g');
  await expectText(page, '#md-summary', /들어간 재료 합계 6,000원[\s\S]*완성량 1kg/, '미리 보기: 3,000 + 3,000 = 6,000원 (1kg)');
  await page.fill('#md-yield', '');
  await page.click('[data-act="md-save"]');
  await expectText(page, '#e-mdYield', /완성량을 0보다 큰 숫자로/, '완성량 빠지면 저장 안 함');
  await page.fill('#md-yield', '1');
  await page.click('[data-act="md-save"]');
  await page.waitForFunction(() => location.hash === '#/demo/ingredients');
  await toastHas(page, /특제 소스.*등록했어요/, '등록 안내');
  const madeId = await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.name === '특제 소스').id);
  const madeNow = () => page.evaluate(id => { const i = window.__LW_DEBUG__.Data.demo.ingredients.find(x => x.id === id); return [i.made, i.price, i.packSize, i.packUnit]; }, madeId);
  check('단가 자동 계산 (1kg에 6,000원)', await madeNow(), [true, 6000, 1, 'kg']);
  await expectText(page, '#made-list', /특제 소스[\s\S]*완성량 1kg · 들어간 재료 2개 · 재료비 6,000원/, '직접 만든 재료 목록');
  check('미소된장에 "넣은 직접 만든 재료" 표시', await textOf(page, '#ing-list [data-ing="d-miso"]'), /넣은 직접 만든 재료: 특제 소스/);

  section('A12-13. 가격 변동 기록 · 오른 재료 알림 · 직접 만든 재료도 따라 바뀜');
  check('처음엔 오른 재료 알림 없음', await page.locator('#price-alerts').count(), 0);
  await page.getByRole('button', { name: '돈카츠 소스 수정' }).click();
  await page.waitForSelector('#ing-form');
  check('기록 없을 때 안내', await page.locator('#price-history-empty').count(), 1);
  await page.fill('#if-price', '15000');
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('직접 만든 재료도 새 단가로 (3,750 + 3,000)', (await madeNow())[1], 6750);
  await expectText(page, '#price-alerts', /값이 오른 재료 1개[\s\S]*돈카츠 소스[\s\S]*\+25%[\s\S]*카츠 한 그릇 재료비 \+120원/, '재료 관리: 오른 재료와 메뉴 영향(80g × 1.5원 = 120원)');
  await nav(page, '#/demo/home');
  await expectText(page, '#price-alerts', /돈카츠 소스[\s\S]*재료 관리에서 기록 보기/, '홈에도 알림');
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '돈카츠 소스 수정' }).click();
  await page.waitForSelector('#price-history');
  await page.click('#price-history summary');
  await expectText(page, '#price-history', /가격 변동 기록 1건[\s\S]*12,000원 → 15,000원/, '수정 화면에 가격 변동 기록');
  await page.fill('#if-price', '12000');
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('기록 2건 쌓임', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.priceLog.filter(x => x.ingId === 'd-sauce').length), 2);
  await expectEval(page, () => document.querySelectorAll('#price-alerts').length, null, 0, '원래 값으로 내리면 알림 사라짐');
  check('직접 만든 재료도 원래대로', (await madeNow())[1], 6000);
  await page.getByRole('button', { name: '미소된장 삭제' }).click();
  await expectText(page, '.sheet', /특제 소스/, '들어간 재료를 지우려 하면 직접 만든 재료 안내');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  section('A12-14. 옵션 (곱빼기)');
  await nav(page, '#/demo/menu/demo-udon');
  const udon = await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo, C = window.CostCalc, m = st.menus.find(x => x.id === 'demo-udon'); const k = C.menuCost(m, C.indexById(C.resolveMade(st.ingredients))); return { price: m.price, cost: k.cost, rate: C.fmtPct((k.cost + 600) / (m.price + 2000) * 100) }; });
  await page.click('#new-option-btn');
  await page.locator('.sheet [data-act="op-preset"]', { hasText: '곱빼기' }).click();
  check('자주 쓰는 옵션 버튼 → 이름', await page.inputValue('#op-name'), '곱빼기');
  await page.fill('#op-price', '2000');
  await page.locator('label:has(input[name="opMode"][value="quick"])').click();
  await page.fill('#op-quick-input', '600');
  await expectText(page, '#op-rate', '원가율 ' + udon.rate + ' · 재료비 빼고 남는 금액 ' + Math.round(udon.price + 2000 - udon.cost - 600).toLocaleString('ko-KR') + '원', '옵션 미리 보기: (재료비 + 600) ÷ (판매가 + 2,000)');
  await page.click('#opt-form button[type="submit"]');
  await toastHas(page, /‘곱빼기’ 옵션을 추가했어요/, '옵션 추가 안내');
  await expectText(page, '#opt-list', new RegExp('곱빼기 \\+2,000원[\\s\\S]*' + udon.rate.replace('.', '\\.')), '옵션 목록에 원가율');

  section('A12-15. 세트 메뉴');
  await nav(page, '#/demo/menus');
  await page.click('#new-set-btn');
  await page.fill('#sf-name', '돈카츠 우동 세트');
  await page.fill('#sq-demo-roskatsu', '1');
  await page.fill('#sf-price', '11000');
  await page.click('#set-form button[type="submit"]');
  await expectText(page, '#e-setItems', /2그릇 이상/, '한 그릇만이면 세트 저장 안 함');
  await page.fill('#sq-demo-udon', '1');
  const setRate = await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo, C = window.CostCalc, map = C.indexById(C.resolveMade(st.ingredients)); const c = ['demo-roskatsu', 'demo-udon'].reduce((a, id) => a + C.menuCost(st.menus.find(m => m.id === id), map).cost, 0); return C.fmtPct(c / 11000 * 100); });
  await expectText(page, '#set-preview', new RegExp('따로 사면 12,000원[\\s\\S]*원가율 ' + setRate.replace('.', '\\.') + '[\\s\\S]*1,000원 싸요'), '세트 미리 보기: 따로 사면·원가율·할인');
  await page.click('#set-form button[type="submit"]');
  await toastHas(page, /돈카츠 우동 세트.*만들었어요. 세트 원가율/, '세트 만들기 안내');
  await expectText(page, '#set-list', /돈카츠 우동 세트 · 11,000원[\s\S]*로스카츠 \+ 미니 우동[\s\S]*1,000원 할인/, '세트 목록');

  section('A12-16. 수수료·부가세 (설정)');
  await nav(page, '#/demo/settings');
  await expectText(page, '#fee-summary', /아직 빼는 금액이 없어요/, '처음엔 빼는 금액 없음');
  await page.click('#vat-switch');
  await page.fill('#fee-card', '1.5');
  await page.fill('#fee-dshare', '40');
  await page.fill('#fee-delivery', '12.5');
  await expectText(page, '#fee-summary', '판매가 10,000원이면 부가세 909원 · 수수료 590원(평균 5.9%), 모두 1,499원이 빠져요.', '설정 요약: 부가세 1/11 + 평균 수수료 5.9%');
  await page.fill('#fee-card', '120');
  await expectText(page, '#fee-card + .suffix ~ *, .field:has(#fee-card) .field-error', /0~100/, '100 넘으면 안내');
  await page.fill('#fee-card', '1.5');
  check('저장된 설정', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.fees), { cardRate: 1.5, deliveryShare: 40, deliveryRate: 12.5, vatIncluded: true });
  await nav(page, '#/demo/menu/demo-roskatsu');
  await expectText(page, '#v-net', /수수료·부가세까지 빼면 한 그릇에 2,321원 남아요 · 부가세 727원 · 수수료 472원/, '메뉴: 8,000 − 4,480 − 727 − 472 = 2,321원');
  check('원가율은 그대로 56%', await textOf(page, '#v-rate'), '56%');
  await nav(page, '#/demo/bep');
  await expectText(page, '#bep-fee-note', /수수료와 부가세를 뺀 금액/, '손익분기점: 수수료·부가세 뺀 금액 안내');
  check('한 달 예상 이익에 수수료·부가세 칸', await page.locator('#pf-deduct').count(), 1);
  await nav(page, '#/demo/settings');
  await page.click('#vat-switch');
  for (const id of ['#fee-card', '#fee-dshare', '#fee-delivery']) await page.fill(id, '');
  await expectText(page, '#fee-summary', /아직 빼는 금액이 없어요/, '모두 지우면 원래대로');
  await nav(page, '#/demo/menu/demo-roskatsu');
  check('끄면 메뉴에 수수료 줄 없음', await page.locator('#v-net').count(), 0);
  check('참고용 안내', await textOf(page, '#ref-note'), /참고용 숫자예요/);

  section('A12-17. 입력 실수 경고 (단위 1000배)');
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '돼지 등심 수정' }).click();
  await page.waitForSelector('#ing-form');
  await page.selectOption('#if-unit', 'g');
  await page.click('#ing-form button[type="submit"]');
  await expectText(page, '#if-sanity', /1kg에 12,000,000원이에요. 산 양 단위를 kg 대신 g으로 잘못 고르지 않았나요\? 맞다면 저장을 한 번 더/, '재료 저장 전 확인 (창 안에서)');
  check('아직 저장 안 됨', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.id === 'd-loin').packUnit), 'kg');
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('한 번 더 누르면 저장', await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.id === 'd-loin').packUnit), 'g');
  check('재료 목록에도 표시', await textOf(page, '#ing-list [data-ing="d-loin"] .ing-odd'), /kg 대신 g/);
  await nav(page, '#/demo/menu/demo-roskatsu');
  await expectText(page, '#sanity-warn', /돼지 등심 한 가지 값이 1,800,000원으로 판매가보다 비싸요/, '메뉴 화면 경고');
  await nav(page, '#/demo/home');
  await expectText(page, '#home-alerts', /로스카츠[\s\S]*입력 확인/, '홈 확인할 메뉴에 입력 확인');
  await nav(page, '#/demo/menu/demo-roskatsu/edit');
  await expectText(page, '#draft-sanity', /판매가보다 비싸요/, '메뉴 수정 화면에도 바로 표시');
  await page.getByRole('button', { name: '바꾼 내용 저장하기' }).click();
  await expectText(page, '.sheet', /입력한 값이 맞나요\?[\s\S]*1000배/, '메뉴 저장 전 확인 창');
  await page.getByRole('button', { name: '다시 확인' }).click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('다시 확인 → 수정 화면 그대로', await page.evaluate(() => location.hash), '#/demo/menu/demo-roskatsu/edit');
  await page.getByRole('button', { name: '바꾼 내용 저장하기' }).click();
  await page.getByRole('button', { name: '이대로 저장' }).click();
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-roskatsu');
  check('이대로 저장 → 저장됨', true, true);
  await nav(page, '#/demo/ingredients');
  await page.getByRole('button', { name: '돼지 등심 수정' }).click();
  await page.selectOption('#if-unit', 'kg');
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await nav(page, '#/demo/menu/demo-roskatsu');
  check('kg로 되돌리면 경고 사라짐', await page.locator('#sanity-warn').count(), 0);
  await expectText(page, '#v-cost', '4,480원', '원가 원래대로');

  section('A12-18. 개인정보처리방침 · 이용약관');
  await nav(page, '#/demo/settings');
  await page.click('#privacy-link');
  await expectText(page, '#main h1', '개인정보처리방침', '개인정보처리방침 화면');
  check('처리 항목·위탁·권리·문의 안내', await textOf(page, '#main'), /카카오 회원번호[\s\S]*Supabase[\s\S]*회원 탈퇴[\s\S]*개인정보 보호책임자/);
  check('연락처 빈칸 표시', await textOf(page, '#privacy-contact'), '[연락처를 적어 주세요]');
  await page.getByRole('link', { name: '이용약관 보기' }).click();
  await expectText(page, '#main h1', '이용약관', '이용약관 화면');
  check('참고용 조항', await textOf(page, '#main'), /계산 결과는 참고용이에요/);
  await page.getByRole('link', { name: '뒤로' }).click();
  await page.waitForFunction(() => location.hash === '#/demo/settings');
  check('뒤로 → 설정으로', await page.evaluate(() => location.hash), '#/demo/settings');

  section('A13. 휴대폰 폭(360px) 가로 스크롤 없음 · 다크 모드');
  await page.setViewportSize({ width: 360, height: 740 });
  const routes = ['#/welcome', '#/demo/home', '#/demo/menus', '#/demo/menu/demo-roskatsu', '#/demo/menu/demo-roskatsu/edit', '#/demo/ingredients', '#/demo/ingredients/prices', '#/demo/share', '#/demo/print', '#/demo/compare', '#/demo/vendor', '#/demo/vendor/d-loin', '#/demo/bep', '#/demo/settings', '#/my/home', '#/demo/ingredients/made/new', '#/demo/ingredients/made/' + madeId, '#/demo/menu/demo-udon', '#/privacy', '#/terms'];
  const overflow = [];
  for (const h of routes) {
    await nav(page, h);
    if (h === '#/demo/vendor/d-loin') await page.locator('label:has(#q-dq-1)').click();
    if (h === '#/demo/bep') await page.getByRole('button', { name: '여러 메뉴로 계산하기' }).click();
    await page.waitForTimeout(150);
    const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    if (w.sw > w.cw) overflow.push(`${h} (${w.sw}>${w.cw})`);
  }
  check(routes.length + '개 화면 모두 가로 스크롤 없음', overflow, []);
  await page.setViewportSize({ width: 390, height: 844 });

  section('A14. 로그인 미설정 안내');
  await nav(page, '#/my/home');
  await expectText(page, '#main', /카카오 로그인이 아직 설정되지 않았어요/, '미설정 안내');
  check('예시 가게 버튼 제공', await page.getByRole('button', { name: '예시 가게 둘러보기' }).isVisible(), true);
  check('카카오 버튼 숨김', await page.getByRole('button', { name: '카카오로 시작하기' }).count(), 0);

  section('A15. 업종 바꾸기 (예시 가게) · 더보기 · 화면 안 위치 링크');
  await nav(page, '#/demo/home');
  await expectText(page, '#ind-chip', '업종 양식·카츠', '홈 위에 업종 표시');
  await page.click('#ind-chip');
  await page.waitForFunction(() => location.hash === '#/demo/settings#industry-h' && !!document.querySelector('#industry-h'));
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'industry-h').catch(() => {});
  check('설정의 업종 칸으로 바로 이동', await page.evaluate(() => document.activeElement && document.activeElement.id), 'industry-h');
  check('지금 업종이 선택돼 있음', await page.isChecked('#set-ind-katsu'), true);
  await page.click('#set-ind-cafe');
  await expectText(page, '.sheet', /예시 가게를 카페 예시로 바꿀까요\?/, '바꾸기 전에 확인');
  await page.getByRole('button', { name: '취소' }).click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('취소하면 그대로', [await page.isChecked('#set-ind-katsu'), await page.evaluate(() => window.__LW_DEBUG__.Data.demo.storeName)], [true, '예시 돈카츠집']);
  await page.click('#set-ind-cafe');
  await page.getByRole('button', { name: '바꾸기' }).click();
  await toastHas(page, /예시 가게를 카페로 바꿨어요/, '카페 예시로 바뀜');
  await nav(page, '#/demo/home');
  await expectText(page, '#main h1', '예시 카페', '예시 카페 홈');
  check('카페 홈 큰 카드: 직접 만든 재료', await page.$$eval('#home-grid .hc-title', els => els.map(e => e.textContent)), ['메뉴 원가', '손익분기점', '재료 관리', '직접 만든 재료']);
  check('카페 더보기: 구매처 가격 비교 포함', await page.$$eval('#home-more [data-more]', els => els.map(e => e.dataset.more)), ['compare', 'vendor', 'prices', 'common', 'history', 'sets', 'fees', 'share', 'settings']);
  await page.click('#home-more summary');
  await page.click('#home-more [data-more="fees"]');
  await page.waitForFunction(() => location.hash === '#/demo/settings#fees-h' && !!document.querySelector('#fees-h'));
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'fees-h').catch(() => {});
  check('더보기 → 설정의 수수료·부가세로 바로', await page.evaluate(() => document.activeElement.id), 'fees-h');
  await nav(page, '#/demo/home');
  check('더보기 펼친 상태 기억', await page.evaluate(() => document.querySelector('#home-more').open), true);
  await nav(page, '#/demo/menu/demo-americano');
  await expectText(page, '#v-cost', '800원', '아메리카노: 원두 500 + 얼음 150 + 컵·뚜껑·빨대 150');
  await expectText(page, '#v-rate', '20%', '아메리카노 원가율 20%');
  await nav(page, '#/demo/menu/new');
  check('새 메뉴: 카페 → 대분류 디저트·목표 30%', [await page.inputValue('#mf-major'), await page.inputValue('#mf-target')], ['디저트', '30']);
  await nav(page, '#/demo/ingredients#common-h');
  check('재료 관리 › 공통 비용 링크가 열림', [await textOf(page, '#main h1'), await page.evaluate(() => document.activeElement.id)], ['재료 관리', 'common-h']);
  const allInd = await page.evaluate(() => {
    const D = window.__LW_DEBUG__;
    return D.industries.map(x => {
      const st = D.demoFor(x.id), ks = st.menus.map(m => D.costOf(m, st));
      return [x.id, st.menus.length >= 3, ks.every(k => k.complete), ks.every(k => !window.CostCalc.sanityIssues(k).length), ks.every(k => k.rate > 10 && k.rate < 60)];
    });
  });
  check('7개 업종 예시: 메뉴 3개 이상·모두 계산됨·입력 실수 경고 없음·원가율 10~60%', allInd, allInd.map(r => [r[0], true, true, true, true]));
  await page.setViewportSize({ width: 360, height: 740 });
  const indOverflow = [];
  for (const h of ['#/welcome', '#/demo/home', '#/demo/settings']) {
    await nav(page, h);
    const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    if (w.sw > w.cw) indOverflow.push(h);
  }
  check('360px: 업종 고르기·카페 홈·설정 가로 스크롤 없음', indOverflow, []);
  await page.setViewportSize({ width: 390, height: 844 });
  await nav(page, '#/welcome');
  await page.click('#pick-etc');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-roskatsu');
  await toastHas(page, /기타 업종은 따로 준비한 예시가 없어서 돈카츠집 예시를/, '기타 → 돈카츠집 예시와 안내');
  await nav(page, '#/demo/settings');
  check('기타로 표시', await page.isChecked('#set-ind-etc'), true);
  await page.click('#set-ind-meat');
  await page.getByRole('button', { name: '바꾸기' }).click();
  await toastHas(page, /고기집으로 바꿨어요/, '고기집 예시');
  await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo; st.storeName = '바꾼 이름'; });
  await nav(page, '#/demo/settings');
  await page.click('[data-act="reset-demo"]');
  await page.click('.sheet [data-act="confirm-yes"]');
  await toastHas(page, /처음 상태로 되돌렸어요/, '예시 초기화');
  check('초기화해도 지금 업종(고기집) 예시로', await page.evaluate(() => [window.__LW_DEBUG__.Data.demo.industry, window.__LW_DEBUG__.Data.demo.storeName]), ['meat', '예시 고깃집']);

  section('A16. 더 단순하게: 메뉴 상세 접기 · 짧은 예시 안내 · 더보기 위치 · 분식 예시 이익');
  await nav(page, '#/demo/settings');
  await page.click('#set-ind-bunsik');
  await page.getByRole('button', { name: '바꾸기' }).click();
  await toastHas(page, /분식으로 바꿨어요/, '분식 예시');
  await page.evaluate(() => localStorage.setItem('lw.menuMore', '0'));
  await nav(page, '#/demo/menu/demo-gimbap');
  check('더 자세히 보기는 처음엔 접힘', await page.evaluate(() => document.getElementById('menu-more').open), false);
  check('접혀 있으면 한 달 판매량 입력은 안 보임', await page.isVisible('#sales-input'), false);
  check('핵심 숫자·재료별 금액·원가율 비교는 바로 보임', [await page.isVisible('#v-rate'), await page.isVisible('#ing-h'), await page.isVisible('#peer-switch')], [true, true, true]);
  check('순서: 재료별 금액 → 원가율 비교 → 더 자세히 보기', await page.evaluate(() => {
    const a = document.getElementById('ing-h'), b = document.getElementById('cmp-h'), m = document.getElementById('menu-more');
    return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(b.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
  }), true);
  const shortH = await page.evaluate(() => document.documentElement.scrollHeight);
  check('아래 버튼 글자가 세 줄 이상으로 꺾이지 않음', await page.$$eval('.menu-actions > .btn', els => els.every(e => e.getBoundingClientRect().height < 100)), true);
  await expectText(page, '#suggest-price', /지키고 있어요\. 그대로 두셔도 돼요/, '목표를 지키면 그대로 두라고 안내');
  check('값을 내리라는 말로 읽히는 문구 없음', /가장 낮은/.test(await textOf(page, '#suggest-price')), false);
  await page.click('#menu-more > summary');
  check('펼치면 한 달 판매량이 보임', await page.isVisible('#sales-input'), true);
  check('펼친 상태를 기억', await page.waitForFunction(v => localStorage.getItem('lw.menuMore') === v, '1').then(() => '1', () => 'timeout'), '1');
  const longH = await page.evaluate(() => document.documentElement.scrollHeight);
  check('접으면 화면이 짧아짐', shortH < longH - 500, true);
  await nav(page, '#/demo/menu/demo-tteokbokki');
  check('다른 메뉴에서도 펼친 채로', await page.evaluate(() => document.getElementById('menu-more').open), true);
  await page.click('#menu-more > summary');
  check('접은 상태도 기억', await page.waitForFunction(v => localStorage.getItem('lw.menuMore') === v, '0').then(() => '0', () => 'timeout'), '0');
  await nav(page, '#/demo/menu/demo-gimbap#sales-h');
  check('한 달 판매량으로 바로 가는 링크면 펼쳐서 보여 줌', [await page.evaluate(() => document.getElementById('menu-more').open), await page.isVisible('#sales-input')], [true, true]);
  await nav(page, '#/demo/home');
  check('홈은 노란 안내 대신 가게 이름 옆 버튼 + 한 줄 표시', [await page.locator('#main .mode-banner').count(), await page.isVisible('#home-start-my'), /이 기기에만 저장/.test(await textOf(page, '#main > div:first-child p'))], [0, true, true]);
  check('홈 첫 화면에 큰 카드 4개가 다 보임', await page.evaluate(() => {
    const cards = document.querySelectorAll('#home-grid .home-card');
    return cards.length === 4 && cards[3].getBoundingClientRect().bottom <= innerHeight;
  }), true);
  check('더보기가 계절 팁보다 위', await page.evaluate(() => {
    const m = document.getElementById('home-more'), tk = document.querySelector('.ticker');
    return !!(m.compareDocumentPosition(tk) & Node.DOCUMENT_POSITION_FOLLOWING);
  }), true);
  await nav(page, '#/demo/menu/demo-gimbap');
  check('다른 화면의 예시 안내는 한 줄', await textOf(page, '#demo-banner'), /예시 가게예요\. 바꿔도 이 기기에만 저장돼요\./);
  await nav(page, '#/demo/home');
  check('분식 예시 한 달 예상 이익이 플러스', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /한 달 예상 이익 약 [1-9]/);

  section('A17. 맨 위 돋보기: 기능·메뉴·재료 찾아서 바로 가기');
  const gsSearch = async (text) => {
    await page.fill('#gs-input', text);
    return page.$$eval('#gs-results .gs-item .li-title', els => els.map(e => e.textContent.trim()));
  };
  check('홈 맨 위에 돋보기', await page.isVisible('#search-btn'), true);
  await page.click('#search-btn');
  await page.waitForFunction(() => location.hash === '#/demo/search');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'gs-input');
  check('찾기 화면: 글자 칸에 바로 입력', true, true);
  check('아무것도 안 적으면 모든 기능 목록', (await page.$$eval('#gs-results [data-gs="feat"]', els => els.length)) >= 15, true);
  check('평소 말로 찾기: 카드 → 수수료·부가세', await gsSearch('카드'), ['수수료·부가세']);
  check('평소 말로 찾기: 배민 수수료 → 수수료·부가세', await gsSearch('배민 수수료'), ['수수료·부가세']);
  check('평소 말로 찾기: 본전 → 손익분기점', (await gsSearch('본전'))[0], '손익분기점');
  check('평소 말로 찾기: 엑셀 → 내보내기·공유', (await gsSearch('엑셀'))[0], '내보내기·공유');
  check('메뉴·재료 이름으로 찾기: 김밥', await gsSearch('김밥'), ['김밥', '김밥김', '김밥 단무지', '김밥 햄']);
  check('예시 가게에서 직원 찾으면 ‘내 가게에서’ 쓰는 기능이라고 안내', await gsSearch('직원'), ['직원 초대·여러 가게 (내 가게에서)']);
  check('엉뚱한 결과 섞이지 않음: 메뉴 추가 → 새 메뉴 추가만', await gsSearch('메뉴 추가'), ['새 메뉴 추가']);
  check('목표 → 목표 원가율 바꾸기', await gsSearch('목표'), ['목표 원가율 바꾸기']);
  check('목표 원가율 → 목표 원가율 바꾸기만', await gsSearch('목표 원가율'), ['목표 원가율 바꾸기']);
  check('도움말·사용법 → 도움말', [await gsSearch('도움말'), await gsSearch('사용법')], [['도움말'], ['도움말']]);
  check('예시 가게에서 로그인 → 내 가게 시작하기', await gsSearch('로그인'), ['내 가게 시작하기 (카카오 로그인)']);
  check('같은 것 다른 이름: 달걀 → 계란, 떡뽁이 → 떡볶이', [await gsSearch('달걀'), (await gsSearch('떡뽁이'))[0]], [['계란'], '떡볶이']);
  check('판매가 → 메뉴 원가', (await gsSearch('판매가'))[0], '메뉴 원가');
  await gsSearch('없는말없는말');
  await expectText(page, '#gs-empty', /‘없는말없는말’에 맞는 기능·메뉴·재료가 없어요/, '결과 없음 안내');
  await page.click('[data-act="gs-clear"]');
  check('모든 기능 보기 → 칸 비우고 목록', [await page.inputValue('#gs-input'), (await page.$$eval('#gs-results [data-gs="feat"]', els => els.length)) >= 15], ['', true]);
  await gsSearch('수수료');
  await page.click('#gs-results [data-key="fees"]');
  await page.waitForFunction(() => location.hash === '#/demo/settings#fees-h' && document.activeElement && document.activeElement.id === 'fees-h');
  check('기능 결과 → 설정의 수수료 칸으로 바로', true, true);
  check('다른 화면 맨 위에도 돋보기', await page.isVisible('#search-btn'), true);
  await page.click('#search-btn');
  await page.waitForFunction(() => location.hash === '#/demo/search');
  check('다시 열면 찾던 말이 남아 있음', await page.inputValue('#gs-input'), '수수료');
  check('뒤로 → 찾기를 연 화면(설정)으로', await page.getAttribute('.topbar a[aria-label="뒤로"]', 'href'), '#/demo/settings#fees-h');
  await page.fill('#gs-input', '김밥');
  await page.press('#gs-input', 'Enter');
  await page.waitForFunction(() => location.hash === '#/demo/menu/demo-gimbap');
  check('엔터 → 첫 결과(김밥 메뉴)로', true, true);
  await page.click('#search-btn');
  await gsSearch('계란');
  await page.click('#gs-results [data-act="gs-open-ing"]');
  await page.waitForSelector('#ing-form');
  check('재료 결과 → 재료 관리에서 그 재료 수정 창', [await page.evaluate(() => location.hash), await page.inputValue('#ing-form [name="name"]')], ['#/demo/ingredients#ingrow-dx-egg', '계란']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#/demo/search');
  check('브라우저 뒤로 → 찾기 결과 그대로', await page.inputValue('#gs-input'), '계란');
  check('재료 결과에 구매처 가격 비교 링크', await page.locator('#gs-results a[href="#/demo/vendor/dx-egg"]').count(), 1);
  await page.setViewportSize({ width: 360, height: 740 });
  const gsOverflow = [];
  for (const h of ['#/demo/search', '#/demo/home', '#/demo/menu/demo-gimbap', '#/demo/ingredients']) {
    await nav(page, h);
    const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, tb: (() => { const b = document.querySelector('.topbar'); return b ? b.scrollWidth <= b.clientWidth + 1 : true; })() }));
    if (w.sw > w.cw || !w.tb) gsOverflow.push(h);
  }
  check('360px: 돋보기를 넣어도 맨 위 줄·화면 넘침 없음', gsOverflow, []);
  await page.setViewportSize({ width: 390, height: 844 });

  section('A18. 재료 관리 바로 가기 · 예시 설정 정리 · 재료별 금액 5줄 · 돈가스로 찾기');
  await nav(page, '#/demo/ingredients');
  check('재료 관리 위에 바로 가기 2줄', await page.$$eval('#ing-jump .li-title', els => els.map(e => e.textContent.replace(/\s+/g, ' ').trim())), ['직접 만든 재료 0개', '공통 비용 1개']);
  check('바로 가기가 재료 목록보다 위', await page.evaluate(() => !!(document.getElementById('ing-jump').compareDocumentPosition(document.getElementById('ing-list')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
  await page.click('#jump-common');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'common-h');
  check('공통 비용으로 바로 이동', await page.evaluate(() => document.getElementById('common-h').getBoundingClientRect().top < innerHeight), true);
  await page.click('#jump-made');
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'made-h');
  check('다시 눌러도 직접 만든 재료로 이동', true, true);
  await nav(page, '#/demo/settings');
  check('예시 가게 설정에는 쓸 수 없는 데이터 제공 동의 칸 없음', await page.locator('#consent-h').count(), 0);
  await page.click('#set-ind-katsu');
  await page.getByRole('button', { name: '바꾸기' }).click();
  await toastHas(page, /양식·카츠로 바꿨어요/, '돈카츠집 예시');
  await nav(page, '#/demo/menu/demo-roskatsu');
  const rosLines = await page.$$eval('.ing-row', els => els.length);
  check('로스카츠: 비싼 재료 5줄만 먼저', await page.$$eval('.ing-row', els => els.filter(e => e.checkVisibility()).length), 5);
  await expectText(page, '#ing-rest summary', new RegExp('나머지 재료 ' + (rosLines - 5) + '개 보기'), '나머지 재료 펼치기 버튼');
  await expectText(page, '#v-sum', '4,480원', '합계는 모든 재료');
  await page.click('#ing-rest > summary');
  check('펼치면 모든 재료', await page.$$eval('.ing-row', els => els.filter(e => e.checkVisibility()).length), rosLines);
  await nav(page, '#/demo/home');
  check('돈카츠집 홈도 큰 카드 4개가 첫 화면에', await page.evaluate(() => { const c = document.querySelectorAll('#home-grid .home-card'); return c[3].getBoundingClientRect().bottom <= innerHeight; }), true);
  check('손해 금액은 ‘약 −’ 순서로', /−약/.test(await textOf(page, '.home-card:has-text("손익분기점") .hc-sub')), false);
  await page.click('#search-btn');
  check('돈가스 → 로스카츠·히레카츠', (await gsSearch('돈가스')).filter(x => /카츠$/.test(x)), ['로스카츠', '히레카츠']);

  section('A19. 업종에 맞는 세는 말 · 목표 원가율 안내 · 예시 새 버전 · 누르는 크기');
  check('돈카츠집은 그대로 그릇', await page.evaluate(() => { location.hash = '#/demo/bep'; return new Promise(r => setTimeout(() => r(document.querySelector('#main h1').textContent), 300)); }), '하루에 몇 그릇 팔아야 본전일까요?');
  const switchDemo = async (id, label) => {
    await nav(page, '#/demo/settings');
    await page.click('#set-ind-' + id);
    await page.getByRole('button', { name: '바꾸기' }).click();
    await toastHas(page, new RegExp(label + '(으로|로) 바꿨어요'), label + ' 예시');
  };
  await switchDemo('cafe', '카페');
  await nav(page, '#/demo/bep');
  await expectText(page, '#main h1', '하루에 몇 잔 팔아야 본전일까요?', '카페: 잔');
  check('카페 손익분기점 문장', await textOf(page, '#main'), /하루 \d+잔은 팔아야 본전이에요/);
  check('카페 받침 조사: 잔은 나눠 팔 수 없어서', await textOf(page, '#main'), /잔은 나눠 팔 수 없어서/);
  await nav(page, '#/demo/menu/demo-americano');
  check('카페 메뉴: 한 잔 재료비', await textOf(page, '.tiles'), /한 잔 재료비/);
  check('카페 화면에 그릇이라는 말 없음', /그릇/.test(await textOf(page, '#main')), false);
  await nav(page, '#/demo/menu/new');
  check('카페 새 메뉴: 목표 원가율 처음 값 안내', await textOf(page, '#mf-target ~ .field-help, label:has(#mf-target) .field-help'), /처음 값은 카페 기준 30%예요/);
  check('카페 새 메뉴: 목표 칸 30', await page.inputValue('#mf-target'), '30');
  await nav(page, '#/demo/menu/demo-americano');
  await page.click('#suggest-price [data-act="edit-target"]');
  await expectText(page, '.sheet', /처음 값 30%/, '목표 원가율 바꾸기 창에도 업종 처음 값');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await switchDemo('bakery', '베이커리');
  await nav(page, '#/demo/bep');
  check('베이커리: 개 + 받침 없는 조사(개는)', [await textOf(page, '#main h1'), /개는 나눠 팔 수 없어서/.test(await textOf(page, '#main'))], ['하루에 몇 개 팔아야 본전일까요?', true]);
  check('베이커리: 받침 없는 조사 (한 개를·개는·개면, 개을 아님)', [await page.evaluate(() => [window.CostCalc.UW.haneul, window.CostCalc.UW.eun, window.CostCalc.UW.imyeon]), /개을|개은|개이면/.test(await textOf(page, '#main'))], [['한 개를', '개는', '개면'], false]);
  await switchDemo('meat', '고기집');
  await nav(page, '#/demo/menu/' + await page.evaluate(() => window.__LW_DEBUG__.Data.demo.menus[0].id));
  check('고기집: 1인분 재료비', await textOf(page, '.tiles'), /1인분 재료비/);
  await nav(page, '#/demo/menu/new');
  check('고기집 새 메뉴: 처음 값 40%', await textOf(page, 'label:has(#mf-target) .field-help'), /처음 값은 고기집 기준 40%예요/);
  await nav(page, '#/demo/home');
  check('고기집 홈: 인분이면 본전', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /하루 \d+인분이면 본전/);

  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.storeName = '고친 예시'; });
  await nav(page, '#/demo/settings');
  await page.evaluate(() => localStorage.setItem('lw.demo.ver', '1'));
  await page.reload();
  await toastHas(page, /예시 가게를 새 내용으로 바꿨어요/, '예전 버전 예시 → 새 예시로');
  check('같은 업종의 새 예시', await page.evaluate(() => [window.__LW_DEBUG__.Data.demo.industry, window.__LW_DEBUG__.Data.demo.storeName, localStorage.getItem('lw.demo.ver') !== '1']), ['meat', '예시 고깃집', true]);
  await page.reload();
  await page.waitForTimeout(300);
  check('한 번 바꾼 뒤에는 다시 안 바꿈', await page.locator('#toasts', { hasText: '새 내용으로' }).count(), 0);

  await switchDemo('katsu', '양식·카츠');
  await nav(page, '#/demo/menu/demo-roskatsu');
  check('메뉴 원가: 구매처 가격 비교 링크 누르는 높이 40px 이상', await page.$$eval('.ing-row a.tiny', els => els.filter(e => e.checkVisibility()).every(e => e.getBoundingClientRect().height >= 40)), true);
  await nav(page, '#/demo/home');
  check('홈 업종 표시 높이 40px 이상', await page.evaluate(() => document.getElementById('ind-chip').getBoundingClientRect().height >= 40), true);
  await nav(page, '#/demo/settings');
  check('설정 이용약관·개인정보처리방침 높이 40px 이상', await page.evaluate(() => ['terms-link', 'privacy-link'].every(id => document.getElementById(id).getBoundingClientRect().height >= 40)), true);

  section('A20. 네 번째 점검: 계산 범위·주재료비·손익분기·남는 금액·비교 기준·바로 가기');
  const reopen = async hash => { await nav(page, '#/demo/search'); await nav(page, hash); };
  await switchDemo('bunsik', '분식');
  /* P1-4: 분식 예시 그대로 (고정비 3,730,000원, 한 그릇당 남는 금액 약 2,683.33원, 30일) */
  await reopen('#/demo/bep');
  check('월 본전 1,391 · 하루 목표 47 · 30일 채우면 1,410', [await textOf(page, '#bep-monthly'), await textOf(page, '#bep-daily'), await textOf(page, '#bep-daily-total')], ['1,391그릇', '47그릇', '30일 모두 채우면 1,410그릇']);
  check('어떻게 계산했나요: 반올림 전 2,683.33원으로 1,390.06 → 1,391', await textOf(page, '#bep-result details'), /2,683\.33원 = 1,390\.06그릇 → 올려서 1,391그릇[\s\S]*47그릇 × 30일 = 1,410그릇/);
  /* P1-6: 김밥 다른 가게 비교 */
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.prefs.showPeer = true; });
  await reopen('#/demo/menu/demo-gimbap');
  check('위 원가율은 공통 비용 포함 32.9%', await textOf(page, '#v-rate'), '32.9%');
  check('비교 결론 옆에 기준: 공통 비용 제외 · 29.2% / 32.7% · 3.5%p', await textOf(page, '#cmp-basis'), /^공통 비용 제외 기준 · 내 김밥 29\.2% \/ 비교 평균 32\.7% · 3\.5%p 낮아요/);
  check('예시 가게는 가상 비교 자료라고 표시', await textOf(page, '#cmp-body'), /시연용 가상 비교 자료/);

  /* P0-1: 메뉴 4개 중 1개만 판매가 5,000 · 재료비 950 · 월 100, 고정비 비움 */
  await page.evaluate(() => {
    const st = window.__LW_DEBUG__.Data.demo, base = st.menus[0];
    const mk = (id, name, sales) => Object.assign(JSON.parse(JSON.stringify(base)), { id, name, price: 5000, costMode: 'quick', quickCost: 950, items: [], options: [], salesMode: 'monthly', monthlySales: sales, dailySales: null });
    st.menus = [mk('p1', '김밥', 100), mk('p2', '라면', null), mk('p3', '떡볶이', null), mk('p4', '순대', null)];
    st.commonCosts = []; st.sets = []; st.bep = { mode: 'single', menuId: 'p1', mix: [] };
    st.fixedCosts.forEach(f => { f.amount = null; });
    st.fees = { cardRate: 0, deliveryShare: 0, deliveryRate: 0, vatIncluded: false };
  });
  await reopen('#/demo/home');
  check('홈: 범위를 밝힌 이름 + 금액 옆 범위', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), '입력한 메뉴에서 남는 금액 약 41만 원 (판매량 입력 1/4개 · 고정비 미입력)');
  await reopen('#/demo/bep');
  check('손익: 405,000원 그대로 + 범위', [await textOf(page, '#pf-profit'), await textOf(page, '#profit-sentence'), await textOf(page, '#pf-fixed')], ['405,000원 · 판매량 입력 1/4개 · 고정비 미입력', '고정비 빼기 전, 입력한 메뉴에서 한 달에 약 41만 원 남아요', '아래 ‘한 달 고정비’에 적어 주세요']);
  await reopen('#/demo/share');
  check('공유 글: 앱을 안 열어도 범위가 보임', await page.inputValue('#share-text'), /입력한 메뉴에서 남는 금액: 405,000원 \(판매량 입력 1\/4개 · 고정비 미입력\)/);
  await reopen('#/demo/print');
  check('인쇄 원가표에도 같은 기준', await textOf(page, '#print-profit'), '입력한 메뉴에서 남는 금액 405,000원 (판매량 입력 1/4개 · 고정비 미입력)');
  await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo; st.menus.forEach(m => { m.monthlySales = 100; }); st.fixedCosts[0].amount = 0; });
  await reopen('#/demo/home');
  check('판매량을 다 적고 고정비를 직접 0으로 적으면 정상 ‘한 달 예상 이익’', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), '한 달 예상 이익 약 162만 원');
  await reopen('#/demo/bep');
  check('범위 표시 없음', [await page.locator('#profit-scope').count(), await textOf(page, '#pf-profit')], [0, '1,620,000원']);
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.fixedCosts[0].amount = null; });
  await reopen('#/demo/bep');
  check('판매량은 다 적었지만 고정비 빈칸 → 고정비 빼기 전', await textOf(page, '#pf-profit'), '1,620,000원 · 판매량 입력 4/4개 · 고정비 미입력');

  /* P1-5: 카드 수수료 2%, 배달 0%, 부가세 빼기 끔 */
  await page.evaluate(() => { const st = window.__LW_DEBUG__.Data.demo; st.fees = { cardRate: 2, deliveryShare: 0, deliveryRate: 0, vatIncluded: false }; st.menus.forEach((m, i) => { m.monthlySales = i ? null : 100; }); });
  await reopen('#/demo/menu/p1');
  check('메뉴: 재료비를 빼면 4,050원', await textOf(page, '#v-margin'), '4,050원');
  check('메뉴: 수수료까지 빼면 3,950원', await textOf(page, '#v-net'), /수수료·부가세까지 빼면 한 그릇에 3,950원 남아요/);
  await reopen('#/demo/bep');
  check('월 100그릇 → 수수료까지 뺀 고정비 빼기 전 395,000원', await textOf(page, '#pf-profit'), /^395,000원/);
  await reopen('#/demo/compare');
  check('메뉴 비교: 한 그릇 막대 제목 = 수수료 빼기 전', await textOf(page, '#ch-margin'), '한 그릇 재료비를 빼고 남는 금액 (원) · 수수료·부가세 빼기 전');
  check('메뉴 비교: 월간 제목 = 수수료까지 뺀 금액', await textOf(page, '#ch-earn'), '한 달에 벌어 주는 돈 · 수수료·부가세까지 뺀 금액');
  await reopen('#/demo/share');
  check('공유 글: 재료비 뺀 금액과 수수료까지 뺀 금액', await page.inputValue('#share-text'), /김밥: .*재료비 빼고 남는 금액 4,050원 · 수수료·부가세까지 빼면 3,950원/);
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.fees = { cardRate: 0, deliveryShare: 0, deliveryRate: 0, vatIncluded: false }; });

  /* P0-2: 새 메뉴에 판매가만 · 공통 비용 150원 */
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.commonCosts = [{ id: 'cc-side', label: '기본 반찬·물티슈', amount: 150, allMenus: true, except: [] }]; window.__LW_DEBUG__.App.ui.drafts = {}; });
  await reopen('#/demo/menu/new');
  await page.fill('#mf-name', '참치김밥');
  await page.fill('#mf-price', '5000');
  await expectText(page, '#draft-rate', '–', '판매가만: 원가율 –');
  check('남는 금액 –, 공통 비용은 따로 ‘반영’, 낮은 원가율 경고 없음', [await textOf(page, '#draft-margin'), await textOf(page, '#cost-pending'), await page.locator('#draft-sanity').count()], ['–', '재료비를 입력하면 계산해요 · 공통 비용 150원 반영', 0]);
  await page.selectOption('#mf-major', '분식');
  await page.selectOption('#mf-minor', '김밥류');
  await page.fill('#mf-quick', '800');
  await expectText(page, '#draft-rate', '19%', '주재료비 800 + 공통 150 → 19%');
  check('총원가 950 · 남는 금액 4,050', [await textOf(page, '#draft-summary .tile-value'), await textOf(page, '#draft-margin')], ['950원', '4,050원']);
  await page.locator('form[data-submit="save-menu"] button[type="submit"]').first().click();
  await page.waitForFunction(() => /^#\/demo\/menu\/(?!new)/.test(location.hash));
  check('저장하고 다시 열어도 같음', [await textOf(page, '#v-cost'), await textOf(page, '#v-rate'), await textOf(page, '#v-margin')], ['950원', '19%', '4,050원']);

  /* P2-7·P2-8: 두부 500g × 4팩 8,000원 → 6,000원, 한 접시 200g */
  await page.evaluate(() => {
    const st = window.__LW_DEBUG__.Data.demo;
    st.commonCosts = [];
    st.ingredients.push({ id: 't-tofu', name: '두부', packSize: 500, packUnit: 'g', packCount: 4, price: 8000, priceKind: 'actual', updatedAt: new Date().toISOString() });
    st.menus.push(Object.assign(JSON.parse(JSON.stringify(st.menus[0])), { id: 't-jorim', name: '두부조림', price: 6000, costMode: 'items', quickCost: null, items: [{ ingId: 't-tofu', qty: 200, unit: 'g' }], monthlySales: null }));
    localStorage.setItem('lw.menuMore', '0');
  });
  await addQuote('t-tofu', '쿠팡', 500, 4, 6000);
  await expectText(page, '#v-saving', '판매량 입력 필요', '두부조림 판매량 모름');
  check('메뉴 옆 ‘판매량 입력’', await textOf(page, '#quote-preview [data-act="goto-sales"]'), '판매량 입력');
  await page.locator('#quote-preview [data-act="goto-sales"]').click();
  await page.waitForFunction(() => location.hash.indexOf('#/demo/menu/t-jorim') === 0);
  await expectEval(page, () => document.activeElement && document.activeElement.id, null, 'sales-input', '‘더 자세히 보기’를 펼치고 판매량 칸에 도착');
  check('접혀 있던 ‘더 자세히 보기’가 펼쳐짐', await page.evaluate(() => document.getElementById('menu-more').open), true);
  check('판매량 칸 설명: 절약액·메뉴별 월간 비교·월 예상 이익에 함께 쓰임', await textOf(page, '#sales-use'), /구매처를 바꿨을 때 한 달 절약액, 메뉴 비교의 ‘한 달에 벌어 주는 돈’, 한 달 예상 이익/);
  check('돌아가기 버튼', await textOf(page, '#sales-back'), '구매처 가격 비교로 돌아가기');
  await page.fill('#sales-input', '100');
  await page.click('#sales-back');
  await page.waitForFunction(() => location.hash === '#/demo/vendor/t-tofu');
  await expectText(page, '#v-saving', '월 20,000원 절약', '돌아오면 같은 후보 가격으로 월 20,000원 절약 (접시당 200원 × 100)');
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.menus.find(m => m.id === 'p2').monthlySales = null; });
  await reopen('#/demo/bep');
  await page.locator('#profit-result [data-act="goto-sales"]').first().click();
  await page.waitForFunction(() => location.hash.indexOf('#/demo/menu/') === 0);
  check('손익에서 온 판매량 입력도 돌아가기 버튼', await textOf(page, '#sales-back'), '손익분기점·예상 이익으로 돌아가기');
  await reopen('#/demo/menu/t-jorim');
  check('재료 행에 ‘내 구매가 수정’ (구매처 비교와 따로)', await textOf(page, '.ing-row .ing-acts'), /내 구매가 수정[\s\S]*구매처 가격 비교 ›/);
  check('읽어 주기용 이름에는 재료 이름', [await page.getByRole('button', { name: '두부 내 구매가 수정' }).count(), await page.getByRole('link', { name: '두부 구매처 가격 비교 ›' }).count()], [1, 1]);
  check('누르는 높이 40px 이상', await page.$eval('.ing-row .ing-edit', e => e.getBoundingClientRect().height >= 40), true);
  await page.click('.ing-row .ing-edit');
  await expectText(page, '#ing-form .notice', /이 재료를 쓰는 메뉴 1개\(두부조림\)의 원가가 함께 바뀌어요/, '같은 재료를 쓰는 메뉴 안내 유지');
  await page.fill('#if-price', '6000');
  await page.locator('#ing-form button[type="submit"]').click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('저장 후 같은 메뉴에서 재료비 갱신 (8,000 → 6,000원: 800 → 600원)', [await page.evaluate(() => location.hash), await textOf(page, '#v-cost')], ['#/demo/menu/t-jorim', '600원']);

  /* P2-10: 엑셀 범위 안내 · 그대로 다시 불러오기 */
  await reopen('#/demo/share');
  check('내려받기 옆에 다시 불러올 수 있는 범위', await textOf(page, '#xlsx-scope'), /다시 불러올 수 있는 건 ‘재료’ 시트뿐이에요/);
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '엑셀 파일 내려받기' }).click()]);
  await page.setInputFiles('#import-file', { name: '그대로.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: readFileSync(await dl2.path()) });
  await expectText(page, '#import-summary', /^새 재료 0개 · 바뀌는 재료 0개 · 그대로 \d+개/, '내려받은 파일 그대로 → 새 0 · 바뀜 0 · 그대로');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.evaluate(() => localStorage.setItem('lw.menuMore', '1'));

  section('A21. 다섯 번째 점검: 손익분기 기준·판매량 비율·한 줄 결과·찾기·금액 표기');
  await page.evaluate(() => { localStorage.removeItem('lw.demo.v1'); });
  await switchDemo('katsu', '양식·카츠');
  await reopen('#/demo/home');
  check('홈 손익분기점에 기준 메뉴', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /^하루 36그릇이면 본전\(로스카츠 기준\) · 한 달 예상 이익 약 −47만 원$/);
  await reopen('#/demo/share');
  check('공유 글에도 기준 메뉴', await page.inputValue('#share-text'), /손익분기점\(로스카츠 기준\): 하루 목표 36그릇 · 한 달 본전 1,060그릇/);
  await reopen('#/demo/print');
  check('인쇄에도 기준 메뉴', await textOf(page, '#main'), /손익분기점\(로스카츠 기준\) 하루 목표 36그릇/);
  await reopen('#/demo/bep');
  check('손익 화면 배지에 기준', await textOf(page, '#bep-basis'), '로스카츠 기준');
  check('금액 표기: 273만 2,500원 (원은 붙여 씀)', await textOf(page, '#pf-material'), '2,732,500원');
  check('큰 글씨 금액도 붙여 씀', await textOf(page, '.tile:has(#pf-material) .tile-money'), '273만 2,500원');
  await page.getByRole('button', { name: '적어 둔 판매량 비율대로 계산하기' }).click();
  await expectText(page, '#bep-basis', '판매량 비율 기준', '판매량 비율대로 계산');
  check('판매량 비율: 평균 4,286원 · 하루 30 · 월 871', [await textOf(page, '#bep-margin-value'), await textOf(page, '#bep-daily'), await textOf(page, '#bep-monthly')], ['4,286원', '30그릇', '871그릇']);
  check('메뉴별 비율 (월 250·240·150·120그릇)', await textOf(page, 'section[aria-labelledby="basis-h"]'), /로스카츠[\s\S]*32\.9%[\s\S]*미니 우동[\s\S]*15\.8%/);
  await reopen('#/demo/home');
  check('홈도 판매량 비율 기준', await textOf(page, '.home-card:has-text("손익분기점") .hc-sub'), /^하루 30그릇이면 본전\(판매량 비율 기준\)/);
  await page.evaluate(() => { window.__LW_DEBUG__.Data.demo.menus.find(m => m.id === 'demo-udon').monthlySales = null; });
  await reopen('#/demo/bep');
  check('판매량 없는 메뉴는 빠졌다고 안내', await textOf(page, '#bep-sales-skip'), '판매량을 안 적은 메뉴(미니 우동)는 빠져 있어요.');
  await page.getByRole('button', { name: '대표 메뉴 하나로 계산하기' }).click();
  await expectText(page, '#bep-basis', '로스카츠 기준', '대표 메뉴로 되돌리기');

  await page.evaluate(() => { window.__LW_DEBUG__.App.ui.drafts = {}; });
  await reopen('#/demo/menu/new');
  check('아래 한 줄: 판매가 전', await textOf(page, '#draft-bar-text'), '판매가를 적으면 원가율이 나와요');
  await page.fill('#mf-price', '5000');
  await expectText(page, '#draft-bar-text', '한 그릇 재료비를 적으면 원가율이 나와요', '판매가만 적음');
  check('미리 보는 결과에 같은 안내가 두 번 나오지 않음', (await textOf(page, '#draft-summary')).split('재료비를 입력하면 계산해요').length - 1, 1);
  await page.fill('#mf-quick', '950');
  await expectText(page, '#draft-bar-text', '원가율 19% · 남는 금액 4,050원', '재료비까지 적으면 한 줄 결과');
  check('한 줄 결과는 맨 위에서도 화면 아래에 보임', await page.evaluate(() => { scrollTo(0, 0); const r = document.getElementById('draft-bar').getBoundingClientRect(); return r.bottom <= innerHeight + 1 && r.top < innerHeight; }), true);

  await reopen('#/demo/search');
  check('찾기: 구매가 → 재료 관리', (await gsSearch('구매가'))[0], '재료 관리');
  check('찾기(예시): 초대 코드 → 내 가게에서 쓰는 직원 초대', (await gsSearch('초대 코드'))[0], /직원 초대/);

  section('A22. 같은 이름 재료 다시 등록할 때 확인 창 (사용성 테스트)');
  await reopen('#/demo/settings');
  await page.getByRole('button', { name: '예시 가게 처음 상태로 되돌리기' }).click();
  await page.click('.sheet [data-act="confirm-yes"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  const DUP_Q = '같은 이름으로 이미 등록된 재료가 있습니다. 새로 등록하시겠습니까?';
  const ingCount = () => page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.length);
  const ingsNamed = (key) => page.evaluate((k) => window.__LW_DEBUG__.Data.demo.ingredients.filter(i => i.name.toLowerCase().replace(/\s+/g, '') === k).map(i => i.name + '/' + i.price), key);
  const fillNewIng = async (name, size, unit, price) => {
    await page.fill('#if-name', name);
    await page.$eval('#if-name', e => e.blur()); // 자동완성 목록 닫기
    await page.fill('#if-size', String(size));
    await page.selectOption('#if-unit', unit);
    await page.fill('#if-price', String(price));
  };
  const dupDialog = async () => !!(await page.$('#dup-dialog'));
  await reopen('#/demo/ingredients');
  let n0 = await ingCount();
  // 4) 같은 이름이 없으면 바로 등록
  await page.getByRole('button', { name: '새 재료 등록' }).click();
  await page.waitForSelector('#ing-form');
  await fillNewIng('Cheese', 1, 'kg', 20000);
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('같은 이름이 없으면 확인 창 없이 바로 등록', [await dupDialog(), await ingCount()], [false, n0 + 1]);
  await toastHas(page, '‘Cheese’ 재료를 등록했어요.', '등록 알림');
  // 1)·2) 공백·대소문자만 다른 이름 → 확인 창
  await page.getByRole('button', { name: '새 재료 등록' }).click();
  await page.waitForSelector('#ing-form');
  await fillNewIng('  c HEESE ', 500, 'g', 9000);
  await page.click('#ing-form button[type="submit"]');
  await page.waitForSelector('#dup-dialog');
  check('공백·대소문자 무시하고 같은 이름 → 확인 창 문구', await textOf(page, '#dup-title'), DUP_Q);
  check('확인 창 버튼 [예] [아니요]', await page.$$eval('#dup-dialog button', bs => bs.map(b => b.textContent.trim())), ['예', '아니요']);
  check('확인 창에 이미 등록된 재료(산 양·가격) 표시', await textOf(page, '#dup-desc'), /등록된 재료: Cheese[\s\S]*1kg · 20,000원/);
  check('실수 막기: 처음 초점은 [아니요]', await page.evaluate(() => document.activeElement.id), 'dup-no');
  check('확인 창은 대화상자로 읽힘', [await page.getAttribute('#dup-dialog', 'role'), await page.getAttribute('#dup-dialog', 'aria-modal')], ['alertdialog', 'true']);
  check('확인 창이 떠 있는 동안 뒤의 입력 창은 못 누름', await page.$eval('#sheet-root', el => el.hasAttribute('inert')), true);
  await page.keyboard.press('Tab');
  check('Tab은 [예]·[아니요] 사이만 오감', await page.evaluate(() => document.activeElement.id), 'dup-yes');
  await page.keyboard.press('Tab');
  check('Tab 한 번 더 → [아니요]', await page.evaluate(() => document.activeElement.id), 'dup-no');
  // 3) 아니요 → 등록 안 함, 입력 그대로
  await page.getByRole('button', { name: '아니요', exact: true }).click();
  await page.waitForFunction(() => !document.getElementById('dup-dialog'));
  check('[아니요] → 등록 안 함', await ingCount(), n0 + 1);
  check('[아니요] → 입력 창 다시 쓸 수 있음', await page.$eval('#sheet-root', el => el.hasAttribute('inert')), false);
  check('[아니요] → 입력 창과 적은 값 그대로', [!!(await page.$('#ing-form')), await page.inputValue('#if-name'), await page.inputValue('#if-size'), await page.inputValue('#if-price')], [true, '  c HEESE ', '500', '9,000']);
  check('[아니요] → 이름 칸으로 초점', await page.evaluate(() => document.activeElement.id), 'if-name');
  // Esc도 아니요와 같음 (아래 입력 창은 닫히지 않음)
  await page.click('#ing-form button[type="submit"]');
  await page.waitForSelector('#dup-dialog');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('dup-dialog'));
  check('Esc → 아니요처럼 등록 안 하고 입력 창 유지', [await ingCount(), !!(await page.$('#ing-form'))], [n0 + 1, true]);
  // 3) 예 → 새로 등록
  await page.click('#ing-form button[type="submit"]');
  await page.waitForSelector('#dup-dialog');
  await page.getByRole('button', { name: '예', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('[예] → 같은 이름이어도 새로 등록', await ingsNamed('cheese'), ['Cheese/20000', 'c HEESE/9000']);
  // 같은 이름으로 둘 등록해 둔 재료도 이름 그대로면 고칠 수 있음, 다른 재료 이름으로 바꾸는 것은 막음
  const cheese2 = await page.evaluate(() => window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.name === 'c HEESE').id);
  await page.click('[data-act="edit-ing"][data-id="' + cheese2 + '"]');
  await page.waitForSelector('#ing-form');
  await page.fill('#if-price', '9500');
  await page.click('#ing-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('같은 이름 재료도 가격 고치기 됨(확인 창 없음)', await ingsNamed('cheese'), ['Cheese/20000', 'c HEESE/9500']);
  await page.click('[data-act="edit-ing"][data-id="' + cheese2 + '"]');
  await page.waitForSelector('#ing-form');
  await page.fill('#if-name', '돼지 등심');
  await page.$eval('#if-name', e => e.blur());
  await page.click('#ing-form button[type="submit"]');
  await expectText(page, '#e-ingName', '같은 이름의 재료가 이미 있어요. 다른 이름을 적어 주세요', '고칠 때 다른 재료 이름으로 바꾸면 막음');
  check('고칠 때는 확인 창 없음', await dupDialog(), false);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  // 메뉴 안에서 ‘새 재료’로 넣을 때도 같음
  await page.evaluate(() => { window.__LW_DEBUG__.App.ui.drafts = {}; });
  await reopen('#/demo/menu/new');
  await page.locator('label:has(input[name="costMode"][value="items"])').click();
  await page.click('#add-line-btn');
  await page.waitForSelector('#line-form');
  await page.locator('label:has(input[name="lineTab"][value="new"])').click();
  await fillNewIng('돼지등심', 1, 'kg', 11000);
  await page.fill('#lf-qty', '150');
  await page.selectOption('#lf-unit', 'g');
  n0 = await ingCount();
  await page.click('#line-form button[type="submit"]');
  await page.waitForSelector('#dup-dialog');
  check('메뉴에서 새 재료: 확인 창 문구', await textOf(page, '#dup-title'), DUP_Q);
  await page.getByRole('button', { name: '아니요', exact: true }).click();
  await page.waitForFunction(() => !document.getElementById('dup-dialog'));
  check('메뉴에서 [아니요] → 재료·줄 모두 안 넣고 입력 그대로', [await ingCount(), await page.evaluate(() => Object.values(window.__LW_DEBUG__.App.ui.drafts)[0].items.length), await page.inputValue('#if-name'), await page.inputValue('#lf-qty')], [n0, 0, '돼지등심', '150']);
  await page.click('#line-form button[type="submit"]');
  await page.waitForSelector('#dup-dialog');
  await page.getByRole('button', { name: '예', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('메뉴에서 [예] → 새 재료 등록하고 메뉴에 넣음', [await ingCount(), await page.evaluate(() => { const d = Object.values(window.__LW_DEBUG__.App.ui.drafts)[0]; const ing = window.__LW_DEBUG__.Data.demo.ingredients.find(i => i.id === d.items[0].ingId); return ing.name + '/' + ing.price; })], [n0 + 1, '돼지등심/11000']);

  // 직접 만든 재료도 같음
  await reopen('#/demo/ingredients');
  await page.click('#new-made-btn');
  await page.waitForFunction(() => location.hash === '#/demo/ingredients/made/new');
  await page.fill('#md-name', '돈카츠 소스');
  await page.fill('#md-yield', '1');
  await page.selectOption('#md-yield-unit', 'kg');
  const dl1 = await page.$eval('#md-lines .led-ing', el => el.dataset.id);
  await page.selectOption('#md-ing-' + dl1, 'd-miso');
  await page.fill('#md-qty-' + dl1, '300');
  await page.selectOption('#md-unit-' + dl1, 'g');
  const twinOpts = await page.$$eval('#md-ing-' + dl1 + ' option', os => os.map(o => o.textContent).filter(x => /돼지 ?등심/.test(x)));
  check('직접 만든 재료의 재료 고르기: 같은 이름이 둘이면 산 양·가격으로 구분', twinOpts, ['돼지 등심 · 산 양 1kg · 12,000원', '돼지등심 · 산 양 1kg · 11,000원']);
  n0 = await ingCount();
  await page.click('[data-act="md-save"]');
  await page.waitForSelector('#dup-dialog');
  check('직접 만든 재료: 확인 창 문구', await textOf(page, '#dup-title'), DUP_Q);
  await page.getByRole('button', { name: '아니요', exact: true }).click();
  await page.waitForFunction(() => !document.getElementById('dup-dialog'));
  check('직접 만든 재료 [아니요] → 등록 안 하고 이 화면 그대로', [await ingCount(), await page.evaluate(() => location.hash), await page.inputValue('#md-name')], [n0, '#/demo/ingredients/made/new', '돈카츠 소스']);
  await page.click('[data-act="md-save"]');
  await page.waitForSelector('#dup-dialog');
  await page.getByRole('button', { name: '예', exact: true }).click();
  await page.waitForFunction(() => location.hash === '#/demo/ingredients');
  check('직접 만든 재료 [예] → 등록', await ingCount(), n0 + 1);

  // 엑셀 불러오기: 같은 이름이 여럿이면 어느 것인지 몰라 못 읽은 줄로 안내
  await reopen('#/demo/share');
  await page.setInputFiles('#import-file', { name: '재료.csv', mimeType: 'text/csv', buffer: Buffer.from('\ufeff재료 이름,산 양,단위,포장 수,산 가격\n돼지 등심,1,kg,1,13000\n', 'utf8') });
  await expectText(page, '#import-summary', /못 읽은 줄 1개[\s\S]*돼지 등심: 같은 이름의 재료가 2개 있어서 어느 것을 바꿀지 몰라요/, '엑셀: 같은 이름 재료가 둘이면 바꾸지 않고 안내');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await demoCtx.close();

  const darkCtx = await browser.newContext({ ...ctxOpts, colorScheme: 'dark' });
  await darkCtx.addInitScript(openMenuMore);
  const dp = await darkCtx.newPage();
  watch(dp, '다크');
  await dp.goto(BASE + '#/demo/menu/demo-roskatsu');
  const bg = await dp.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const lum = bg.match(/\d+/g).slice(0, 3).map(Number).reduce((a, b) => a + b, 0) / 3;
  check('휴대폰이 다크 모드면 어두운 배경', lum < 60, true);
  await darkCtx.close();

  /* =====================================================================
     B. 내 가게 (카카오 로그인 흉내 + 실제 schema.sql)
     ===================================================================== */
  const sim = await createSupabaseSim(path.join(ROOT, 'supabase', 'schema.sql'));
  // 1~2곳 흐름을 확인하려고 최소 가게 수를 1로 낮춤 (B5 끝에서 실제 규칙 3곳도 확인)
  const setMinStores = n => sim.admin(`create or replace function private.peer_min_stores() returns integer language sql immutable set search_path = '' as $$ select ${n} $$`);
  await setMinStores(1);
  const U1 = '11111111-1111-4111-8111-111111111111';
  const U2 = '22222222-2222-4222-8222-222222222222';
  let kakaoEnabled = true;
  function mockInit(cfg) {
    window.__LW_CONFIG__ = { SUPABASE_URL: cfg.url, SUPABASE_ANON_KEY: cfg.key };
    window.__LW_SUPABASE_FACTORY__ = function (url, key, opts) {
      var storageKey = (opts && opts.auth && opts.auth.storageKey) || 'sb-auth';
      var listeners = [];
      function readSession() { try { return JSON.parse(localStorage.getItem(storageKey)); } catch (e) { return null; } }
      function uidNow() { var s = readSession(); return s && s.user ? s.user.id : null; }
      var auth = {
        getSession: function () {
          var code = new URLSearchParams(location.search).get('code');
          if (code) {
            return window.__lwMock({ kind: 'login', uid: code }).then(function () {
              var s = { access_token: 'mock-' + code, user: { id: code, user_metadata: { name: '테스트 사장님' } } };
              localStorage.setItem(storageKey, JSON.stringify(s));
              return { data: { session: s }, error: null };
            });
          }
          return Promise.resolve({ data: { session: readSession() }, error: null });
        },
        onAuthStateChange: function (cb) { listeners.push(cb); return { data: { subscription: { unsubscribe: function () {} } } }; },
        signInWithOAuth: function (o) {
          sessionStorage.setItem('mock-last-oauth', JSON.stringify({ provider: o.provider, redirectTo: o.options && o.options.redirectTo }));
          var uid = localStorage.getItem('mock-next-user');
          setTimeout(function () { location.assign(o.options.redirectTo + '?code=' + encodeURIComponent(uid)); }, 30);
          return Promise.resolve({ data: { provider: o.provider }, error: null });
        },
        signOut: function () {
          localStorage.removeItem(storageKey);
          listeners.forEach(function (cb) { cb('SIGNED_OUT', null); });
          return Promise.resolve({ error: null });
        }
      };
      function from(table) {
        var q = { table: table, filters: [] };
        function run() {
          if (q.kind !== 'select' && localStorage.getItem('mock-fail-save')) return Promise.resolve({ data: null, error: { message: 'mock network error' } });
          return window.__lwMock({ kind: 'query', token: uidNow(), q: q });
        }
        var b = {
          select: function (c) { if (!q.kind) q.kind = 'select'; q.cols = c; return b; },
          insert: function (v) { q.kind = 'insert'; q.values = v; return b; },
          update: function (v) { q.kind = 'update'; q.values = v; return b; },
          delete: function () { q.kind = 'delete'; return b; },
          eq: function (c, v) { q.filters.push([c, v]); return b; },
          maybeSingle: function () { q.single = 'maybe'; return run(); },
          single: function () { q.single = 'single'; return run(); },
          then: function (a, r) { return run().then(a, r); }
        };
        return b;
      }
      return {
        auth: auth, from: from,
        rpc: function (fn, args) {
          if (localStorage.getItem('mock-fail-rpc')) return Promise.resolve({ data: null, error: { message: 'mock network error' } });
          return window.__lwMock({ kind: 'rpc', token: uidNow(), fn: fn, args: args });
        }
      };
    };
  }
  const authorizeHits = [];
  async function supabaseRoute(route) {
    const req = route.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const u = new URL(req.url());
    if (u.pathname === '/auth/v1/settings') return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ external: { kakao: kakaoEnabled, email: true } }) });
    if (u.pathname === '/auth/v1/authorize') { authorizeHits.push(u.toString()); return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><title>kakao</title><p>mock kakao</p>' }); }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  }
  async function deviceContext(label) {
    const c = await browser.newContext(ctxOpts);
    c.setDefaultTimeout(10000);
    await c.addInitScript(openMenuMore);
    await c.exposeFunction('__lwMock', req => sim.handle(req));
    await c.addInitScript(mockInit, { url: MOCK_URL, key: 'sb_publishable_mock' });
    await c.route(MOCK_URL + '/**', supabaseRoute);
    const p = await c.newPage();
    watch(p, label);
    return { c, p };
  }
  async function kakaoLogin(p, uid) {
    await p.evaluate(u => localStorage.setItem('mock-next-user', u), uid);
    const btn = p.getByRole('button', { name: '카카오로 시작하기' });
    await btn.waitFor();
    await p.waitForFunction(() => { const b = document.querySelector('[data-act="kakao-login"]'); return b && !b.disabled; });
    await btn.click();
    await waitUntil(p, () => location.search === '' && /^#\/my\//.test(location.hash) && !!document.querySelector('#main') && !document.querySelector('.spinner'));
  }
  async function waitSaved(p, name) { await expectText(p, '[data-save-chip]', '저장됨 ✓', name || '자동 저장됨', 8000); }
  async function newMenu(p, o) {
    await nav(p, '#/my/menu/new');
    await p.fill('#mf-name', o.name);
    await p.fill('#mf-price', String(o.price));
    await p.selectOption('#mf-major', o.major);
    await p.selectOption('#mf-minor', o.minor);
    if (o.quickCost) {
      check('새 메뉴는 총액만 적기가 기본', await p.isChecked('input[name="costMode"][value="quick"]'), true);
      await p.fill('#mf-quick', String(o.quickCost));
      await p.getByRole('button', { name: '메뉴 저장하기' }).click();
      await p.waitForFunction(() => /^#\/my\/menu\/[^/]+$/.test(location.hash));
      return;
    }
    await p.locator('label:has(input[name="costMode"][value="items"])').click();
    await p.click('#add-line-btn');
    await p.waitForSelector('#line-form');
    if (o.pick) {
      await p.locator('.pick-item', { hasText: o.pick }).click();
    } else {
      const tabNew = p.locator('label:has(input[name="lineTab"][value="new"])');
      if (await tabNew.count()) await tabNew.click();
      await p.fill('#if-name', o.ing.name);
      await p.fill('#if-size', String(o.ing.size));
      await p.selectOption('#if-unit', o.ing.unit);
      if (o.ing.count > 1) {
        await p.click('#if-more summary');
        await p.fill('#if-count', String(o.ing.count));
      }
      check('포장 수·가격 종류는 접혀 있음(기본 1개·추정가)', await p.$eval('#if-more', d => d.open), !!(o.ing.count > 1));
      await p.fill('#if-price', String(o.ing.price));
    }
    await p.fill('#lf-qty', String(o.qty));
    await p.selectOption('#lf-unit', o.useUnit);
    if (o.sentence) check('한 문장 미리보기', await textOf(p, '#lf-preview'), o.sentence);
    await p.getByRole('button', { name: '이 메뉴에 넣기' }).click();
    await p.waitForFunction(() => !document.querySelector('.sheet'));
    await p.getByRole('button', { name: '메뉴 저장하기' }).click();
    await p.waitForFunction(() => /^#\/my\/menu\/[^/]+$/.test(location.hash));
  }

  section('B1. 카카오 로그인 (기기 1, 계정 U1)');
  const d1 = await deviceContext('기기1');
  const p1 = d1.p;
  await p1.goto(BASE);
  await p1.getByRole('button', { name: '내 가게 시작하기 (카카오 로그인)' }).click();
  await expectText(p1, 'h1', '카카오로 시작하면 어느 휴대폰에서든 내 가게를 불러와요', '로그인 화면');
  await kakaoLogin(p1, U1);
  const oauth = await p1.evaluate(() => JSON.parse(sessionStorage.getItem('mock-last-oauth')));
  check('카카오 공급자로 로그인 요청', oauth.provider, 'kakao');
  check('돌아올 주소 = GitHub Pages 하위 경로', oauth.redirectTo, BASE);
  check('로그인 후 ?code 지우고 내 가게 홈으로', new URL(p1.url()).search + new URL(p1.url()).hash, '#/my/home');
  await expectText(p1, '#main h1', '가게 이름이 무엇인가요?', '내 가게 등록: 가게 이름부터');
  check('제목 가까이 직원 길: ‘초대 코드 입력’', await textOf(p1, '#join-jump-row'), '직원으로 초대받으셨나요? 초대 코드 입력');
  await p1.click('#join-jump');
  await expectEval(p1, () => document.activeElement && document.activeElement.id, null, 'join-code', '누르면 초대 코드 칸으로');
  await nav(p1, '#/my/menu/new');
  check('가게 등록 전 새 메뉴: 어디에 저장되는지 미리 안내', await textOf(p1, '#unnamed-store-note'), /이 카카오 계정의 내 가게\(이름 미정\)에 바로 저장돼요[\s\S]*먼저 초대 코드를 입력/);
  await nav(p1, '#/my/ingredients');
  check('가게 등록 전 재료 관리에도 같은 안내', await p1.locator('#unnamed-store-note').count(), 1);
  await nav(p1, '#/my/home');
  await expectText(p1, '#main h1', '가게 이름이 무엇인가요?', '홈으로 돌아오면 다시 가게 이름부터');
  await p1.getByRole('button', { name: '다음' }).click();
  check('가게 이름 비우고 다음 → 오류', await textOf(p1, '#e-storeName'), '가게 이름을 적어 주세요');
  await p1.fill('#setup-name', '우리 돈카츠');
  await p1.getByRole('button', { name: '다음' }).click();
  await expectText(p1, '#main h1', '우리 돈카츠', '홈 제목 = 가게 이름 (내 가게 중복 없음)');
  check('홈에 내 가게 글자는 한 번만', ((await textOf(p1, '#main')) || '').split('내 가게').length - 1 <= 1, true);
  await expectText(p1, '#main', /첫 메뉴를 등록해 볼까요\?/, '빈 가게 안내');
  check('업종을 안 고르면 빈 가게 + 업종 고르기 표시', [await textOf(p1, '#ind-chip'), await p1.locator('#starter-note').count()], ['업종 고르기', 0]);

  section('B2. 메뉴·재료 입력 (같은 화면) · 재료 재사용 · 단위 제한');
  await nav(p1, '#/my/menu/new');
  await p1.locator('label:has(input[name="costMode"][value="items"])').click();
  await p1.click('#add-line-btn');
  await p1.selectOption('#if-unit', 'L');
  check('산 양이 L이면 쓰는 양은 mL·L만', await p1.$$eval('#lf-unit option', os => os.map(o => o.value)), ['mL', 'L']);
  await p1.selectOption('#if-unit', '개');
  check('산 양이 개면 쓰는 양은 개만', await p1.$$eval('#lf-unit option', os => os.map(o => o.value)), ['개']);
  await p1.keyboard.press('Escape');
  await p1.waitForFunction(() => !document.querySelector('.sheet'));
  await p1.getByRole('button', { name: '메뉴 저장하기' }).click();
  check('빈 칸 저장 → 입력 오류 메시지', await textOf(p1, '#e-name'), '메뉴 이름을 적어 주세요');
  await p1.evaluate(() => { const k = Object.keys(window.__LW_DEBUG__.App.ui.drafts); k.forEach(x => delete window.__LW_DEBUG__.App.ui.drafts[x]); });
  await nav(p1, '#/my/menus');
  await newMenu(p1, { name: '로스카츠', price: 8000, major: '일식', minor: '돈카츠류', ing: { name: '돼지 등심', size: 1, unit: 'kg', price: 12000 }, qty: 150, useUnit: 'g', sentence: '돼지 등심 1kg을 12,000원에 사서 한 그릇에 150g 써요 → 한 그릇 1,800원' });
  await expectText(p1, '#v-cost', '1,800원', '내 로스카츠 재료비 1,800원');
  await expectText(p1, '#v-rate', '22.5%', '내 로스카츠 원가율 22.5%');
  await p1.fill('#sales-input', '250');
  await newMenu(p1, { name: '히레카츠', price: 9000, major: '일식', minor: '돈카츠류', pick: '돼지 등심', qty: 140, useUnit: 'g' });
  await expectText(p1, '#v-cost', '1,680원', '등록한 재료 다시 쓰기 → 1,680원');
  await nav(p1, '#/my/ingredients');
  check('공유 재료: 쓰는 메뉴 2개', await textOf(p1, '.list-item:has-text("돼지 등심")'), /쓰는 메뉴: 로스카츠, 히레카츠/);
  await waitSaved(p1, '계정에 자동 저장 (저장됨 ✓)');
  const row1 = (await sim.admin('select app_state from public.stores where owner_id = $1', [U1]))[0];
  check('DB에 메뉴 2개·재료 1개 저장', [row1.app_state.menus.length, row1.app_state.ingredients.length], [2, 1]);

  section('B3. 다른 기기에서 같은 계정으로 복원');
  const d2 = await deviceContext('기기2');
  const p2 = d2.p;
  await p2.goto(BASE + '#/my/home');
  await kakaoLogin(p2, U1);
  await nav(p2, '#/my/menus');
  await expectText(p2, '#main', /로스카츠.*22\.5%.*히레카츠/, '기기 2에서 메뉴 그대로 불러옴');
  await nav(p2, '#/my/menu/' + row1.app_state.menus[0].id);
  check('판매량도 복원', await p2.inputValue('#sales-input'), '250');
  await nav(p2, '#/my/settings');
  await p2.fill('#store-name', '행복 돈카츠');
  await waitSaved(p2, '기기 2에서 가게 이름 저장');
  await nav(p1, '#/my/home');
  await p1.waitForTimeout(700);
  await p1.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expectText(p1, '#main h1', '행복 돈카츠', '기기 1로 돌아오면 바뀐 내용 불러옴');

  section('B4. 로그아웃 → 화면·기기에서 가게 정보 지움 → 다른 계정(U2)');
  await p2.getByRole('button', { name: '로그아웃' }).click();
  await p2.waitForFunction(() => location.hash === '#/welcome');
  await toastHas(p2, /로그아웃했어요/, '로그아웃 안내');
  check('기기에 남은 가게 캐시·로그인 정보 없음', await p2.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('lw.acct') || k.startsWith('lw-auth'))), []);
  await p2.goBack();
  await p2.waitForTimeout(300);
  check('뒤로 가기 해도 이전 가게 정보 안 보임', /로스카츠|히레카츠|행복 돈카츠/.test(await textOf(p2, '#app')), false);
  await nav(p2, '#/my/home');
  await kakaoLogin(p2, U2);
  await expectText(p2, '#main h1', '가게 이름이 무엇인가요?', 'U2는 빈 가게 → 가게 이름부터');
  await p2.fill('#setup-name', '치즈 하우스');
  await p2.getByRole('button', { name: '다음' }).click();
  await expectText(p2, '#main', /첫 메뉴를 등록해 볼까요\?/, 'U2 첫 메뉴 안내');
  check('U2 화면에 U1 데이터 없음', /로스카츠|히레카츠|행복 돈카츠/.test(await textOf(p2, '#app')), false);
  const peek = await p2.evaluate(uid => window.__lwMock({ kind: 'query', token: window.__LW_DEBUG__.Account.uid, q: { table: 'stores', kind: 'select', cols: 'id, app_state', filters: [['owner_id', uid]], single: 'maybe' } }), U1);
  check('U2가 U1 가게를 직접 조회해도 RLS로 빈 결과', peek.data, null);
  await newMenu(p2, { name: '치즈카츠', price: 10000, major: '일식', minor: '돈카츠류', ing: { name: '치즈카츠 세트', size: 1, unit: '개', price: 4000 }, qty: 1, useUnit: '개' });
  await expectText(p2, '#v-rate', '40%', 'U2 치즈카츠 원가율 40%');
  const u2MenuHash = await p2.evaluate(() => location.hash);

  section('B5. 다른 가게 평균 (실제 집계 함수) · 동의 · 철회');
  await p2.click('#peer-switch');
  await expectText(p2, '#cmp-body', /아직 비교할 가게가 없어요/, 'U1 미동의 → 0곳');
  await p2.getByRole('button', { name: '일식 전체로 비교하기' }).click();
  await expectText(p2, '#cmp-body', /아직 비교할 가게가 없어요[\s\S]*돈카츠류만 비교하기/, '대분류도 0곳');
  check('동의 기본값 꺼짐', (await sim.admin('select share_consent from public.stores where owner_id = $1', [U1]))[0].share_consent, false);
  await nav(p1, '#/my/settings');
  check('동의 스위치 꺼짐 표시', await p1.getAttribute('#consent-switch', 'aria-checked'), 'false');
  await p1.click('#consent-switch');
  await expectText(p1, '.sheet', /3곳 이상 모였을 때만 평균을 보여 줘요/, '동의 화면: 3곳 이상일 때만 평균');
  check('동의 화면: 보이지 않는 것 안내', await textOf(p1, '.sheet'), /가게 이름, 메뉴 레시피, 재료별 구매가/);
  await p1.getByRole('button', { name: '동의하기' }).click();
  await expectEval(p1, () => document.querySelector('#consent-switch') && document.querySelector('#consent-switch').getAttribute('aria-checked'), null, 'true', '동의 켬');
  check('DB 동의 저장', (await sim.admin('select share_consent from public.stores where owner_id = $1', [U1]))[0].share_consent, true);
  await p2.reload();
  await expectText(p2, '#cmp-body .badge-info', '다른 가게 1곳과 비교', 'U1 동의 후 U2: 1곳');
  // U1 = (22.5 + 18.666…) / 2 = 20.583…  → 40 − 20.58 = 19.4%p
  await expectText(p2, '#cmp-sentence', '다른 가게 돈카츠류 원가율 20.6%보다 19.4%p 높아요', '가게 안 메뉴는 평균 후 비교');
  check('다른 가게 이름·레시피 노출 없음', /행복 돈카츠|로스카츠|히레카츠|돼지 등심/.test(await textOf(p2, '#app')), false);
  await nav(p2, '#/my/settings');
  await p2.click('#consent-switch');
  await p2.getByRole('button', { name: '동의하기' }).click();
  await expectEval(p2, () => document.querySelector('#consent-switch').getAttribute('aria-checked'), null, 'true', 'U2도 동의');
  await nav(p1, '#/my/menu/' + row1.app_state.menus[0].id);
  await p1.click('#peer-switch');
  await expectText(p1, '#cmp-sentence', '다른 가게 돈카츠류 원가율 40%보다 17.5%p 낮아요', 'U1은 자기 가게 빼고 U2와 비교');
  await nav(p2, '#/my/settings');
  await p2.click('#consent-switch');
  await expectEval(p2, () => document.querySelector('#consent-switch').getAttribute('aria-checked'), null, 'false', 'U2 동의 철회');
  await p1.reload();
  await expectText(p1, '#cmp-body', /아직 비교할 가게가 없어요/, '철회 → 다음 집계에서 빠짐');
  await nav(p2, u2MenuHash);
  await expectText(p2, '#cmp-body .badge-info', '다른 가게 1곳과 비교', '철회해도 평균 보기는 가능');
  await setMinStores(3);
  await p2.reload();
  await expectText(p2, '#peer-few', /아직 1곳이라 평균을 보여 드릴 수 없어요/, '실제 규칙(3곳): 서버가 평균을 숨김');
  check('평균 숨김 때 원가율 숫자 노출 없음', /20\.6%|22\.5%/.test(await textOf(p2, '#cmp-body')), false);
  await setMinStores(1);

  section('B6. 불러오기 실패와 0곳 구분 · 저장 실패 표시');
  await p1.evaluate(() => localStorage.setItem('mock-fail-rpc', '1'));
  await p1.reload();
  await expectText(p1, '#cmp-body', /다른 가게 평균을 불러오지 못했어요/, '조회 실패 안내 (0곳과 다른 문구)');
  await p1.evaluate(() => localStorage.removeItem('mock-fail-rpc'));
  await p1.getByRole('button', { name: '다시 불러오기' }).click();
  await expectText(p1, '#cmp-body', /아직 비교할 가게가 없어요/, '다시 불러오기 → 정상 결과');
  await p1.evaluate(() => localStorage.setItem('mock-fail-save', '1'));
  await p1.fill('#sales-input', '260');
  await expectText(p1, '[data-save-chip]', '저장 실패 · 다시 시도', '저장 실패 표시', 8000);
  await p1.evaluate(() => localStorage.removeItem('mock-fail-save'));
  await p1.click('[data-save-chip]');
  await waitSaved(p1, '다시 시도 → 저장됨');
  check('DB에 260 저장', (await sim.admin(`select app_state->'menus'->0->>'monthlySales' as v from public.stores where owner_id = $1`, [U1]))[0].v, '260');
  await p1.reload();
  check('로그인 상태로 새로고침해도 같은 화면', new URL(p1.url()).pathname + new URL(p1.url()).hash, SUB + '#/my/menu/' + row1.app_state.menus[0].id);
  await expectText(p1, '#v-rate', '22.5%', '새로고침 후 계정 데이터 표시');

  section('B6-1. 쉬운 입력: 총액만 적기 · 여러 봉지 산 재료');
  await newMenu(p2, { name: '돼지국밥', price: 9000, major: '한식', minor: '국밥류', quickCost: 3600 });
  await expectText(p2, '#v-cost', '3,600원', '총액만 적어도 재료비 3,600원');
  await expectText(p2, '#v-rate', '40%', '총액만 적어도 원가율 40%');
  check('총액 메뉴는 재료별로 나눠 적기 안내', await textOf(p2, '#quick-note'), /총액\(3,600원\)으로만 적은 메뉴/);
  await waitSaved(p2, '총액 메뉴 저장됨');
  const quickRow = (await sim.admin(`select m from public.stores, jsonb_array_elements(app_state->'menus') m where owner_id = $1 and m->>'name' = '돼지국밥'`, [U2]))[0].m;
  check('DB에 costMode·quickCost 저장', [quickRow.costMode, quickRow.quickCost, quickRow.items.length], ['quick', 3600, 0]);
  await newMenu(p2, { name: '김치찌개', price: 8000, major: '한식', minor: '찌개류', ing: { name: '김치', size: 500, unit: 'g', count: 4, price: 20000 }, qty: 200, useUnit: 'g', sentence: '김치 500g × 4포장을 20,000원에 사서 한 그릇에 200g 써요 → 한 그릇 2,000원' });
  await expectText(p2, '#v-cost', '2,000원', '500g 4봉지 20,000원 · 200g → 2,000원');
  await nav(p2, '#/my/menu/new');
  await p2.fill('#mf-name', '빈 총액');
  await p2.fill('#mf-price', '7000');
  await p2.selectOption('#mf-major', '한식');
  await p2.selectOption('#mf-minor', '기타 한식');
  await p2.getByRole('button', { name: '메뉴 저장하기' }).click();
  check('총액 비우고 저장 → 오류', await textOf(p2, '#e-quickCost'), '한 그릇 재료비를 0보다 큰 숫자로 적어 주세요');
  await p2.evaluate(() => { const k = Object.keys(window.__LW_DEBUG__.App.ui.drafts); k.forEach(x => delete window.__LW_DEBUG__.App.ui.drafts[x]); });

  section('B6-1b. 대분류 기타 → 소분류는 직접 적기');
  await nav(p2, '#/my/menu/new');
  await p2.fill('#mf-name', '샐러드볼');
  await p2.fill('#mf-price', '9000');
  await p2.selectOption('#mf-major', '디저트');
  check('디저트 소분류 고르기', await p2.$$eval('#mf-minor option', os => os.map(o => o.value).filter(Boolean)), ['케이크·빵류', '음료·커피류', '빙수·아이스크림류', '기타 디저트']);
  await p2.selectOption('#mf-major', '기타');
  check('기타 → 소분류 칸이 글자 입력으로 바뀜', await p2.$eval('#mf-minor', el => el.tagName), 'INPUT');
  await p2.fill('#mf-quick', '3000');
  await p2.getByRole('button', { name: '메뉴 저장하기' }).click();
  check('기타 소분류 비우면 오류', await textOf(p2, '#e-minor'), '소분류를 적어 주세요');
  await p2.fill('#mf-minor', '  샐러드류 ');
  await p2.getByRole('button', { name: '메뉴 저장하기' }).click();
  await p2.waitForFunction(() => /^#\/my\/menu\/[^/]+$/.test(location.hash));
  await expectText(p2, '#main', /기타 › 샐러드류/, '저장 후 분류 = 기타 › 샐러드류 (앞뒤 공백 정리)');
  await p2.goBack();
  await p2.waitForFunction(() => /^#\/my\/menu\/new$|^#\/my\/menu\/[^/]+$/.test(location.hash));
  await p2.evaluate(() => { const k = Object.keys(window.__LW_DEBUG__.App.ui.drafts); k.forEach(x => delete window.__LW_DEBUG__.App.ui.drafts[x]); });

  section('B6-2. 많이 쓰는 재료 버튼 · 재료 이름 자동완성');
  await nav(p2, '#/my/menu/new');
  await p2.locator('label:has(input[name="costMode"][value="items"])').click();
  await p2.click('#add-line-btn');
  await p2.waitForSelector('#line-form');
  { const tabNew = p2.locator('label:has(input[name="lineTab"][value="new"])'); if (await tabNew.count()) await tabNew.click(); }
  await p2.locator('[data-act="ing-preset"][data-name="계란"]').click();
  check('계란 버튼 → 이름·1판(30개) 채움', [await p2.inputValue('#if-name'), await p2.inputValue('#if-size'), await p2.inputValue('#if-unit'), await p2.inputValue('#lf-unit')], ['계란', '30', '개', '개']);
  check('버튼 누르면 가격 칸으로 이동', await p2.evaluate(() => document.activeElement && document.activeElement.id), 'if-price');
  await p2.fill('#if-price', '6000');
  await p2.fill('#lf-qty', '2');
  check('계란 30개 6,000원 · 2개 → 400원', await textOf(p2, '#lf-preview'), /계란 30개를 6,000원에 사서 한 그릇에 2개 써요 → 한 그릇 400원/);
  await p2.fill('#if-name', '');
  await p2.type('#if-name', '돼지');
  await p2.waitForSelector('#if-name-list:not([hidden])');
  const opts = await p2.$$eval('#if-name-list .ac-opt', os => os.map(o => o.textContent));
  check('‘돼지’ 입력 → 돼지 등심·목살·앞다리살 등 추천', ['돼지 등심', '돼지 목살', '돼지 앞다리살'].every(n => opts.some(o => o.startsWith(n))), true);
  check('자동완성 접근성: 펼침 표시', await p2.getAttribute('#if-name', 'aria-expanded'), 'true');
  await p2.keyboard.press('ArrowDown');
  await p2.keyboard.press('Enter');
  check('↓ + Enter로 첫 추천 선택 → 돼지 등심 1kg, 쓰는 단위 g', [await p2.inputValue('#if-name'), await p2.inputValue('#if-size'), await p2.inputValue('#if-unit'), await p2.inputValue('#lf-unit')], ['돼지 등심', '1', 'kg', 'g']);
  check('선택 후 목록 닫힘', await p2.$eval('#if-name-list', l => l.hidden), true);
  await p2.fill('#if-name', '');
  await p2.type('#if-name', '달걀');
  await p2.waitForSelector('#if-name-list:not([hidden])');
  check('다른 이름(달걀)으로도 계란 추천', await textOf(p2, '#if-name-list'), /계란/);
  await p2.keyboard.press('Escape');
  check('Esc는 목록만 닫고 창은 그대로', [await p2.$eval('#if-name-list', l => l.hidden), !!(await p2.$('.sheet'))], [true, true]);
  await p2.keyboard.press('Escape');
  await p2.waitForFunction(() => !document.querySelector('.sheet'));
  await p2.evaluate(() => { const k = Object.keys(window.__LW_DEBUG__.App.ui.drafts); k.forEach(x => delete window.__LW_DEBUG__.App.ui.drafts[x]); });
  await nav(p2, '#/my/ingredients');
  await p2.getByRole('button', { name: '새 재료 등록' }).click();
  await p2.waitForSelector('#ing-form');
  await p2.type('#if-name', '양파');
  await p2.waitForSelector('#if-name-list:not([hidden])');
  await p2.locator('#if-name-list .ac-opt', { hasText: '1망(15kg)' }).click();
  check('재료 관리에서도 자동완성 → 양파(망) 15kg', [await p2.inputValue('#if-name'), await p2.inputValue('#if-size'), await p2.inputValue('#if-unit')], ['양파(망)', '15', 'kg']);
  await p2.keyboard.press('Escape');
  await p2.waitForFunction(() => !document.querySelector('.sheet'));

  section('B8. 여러 가게(2호점) · 직원 초대 · 보기만 권한 · 덮어쓰기 경고');
  const U3 = '33333333-3333-4333-8333-333333333333';
  const menu1 = row1.app_state.menus[0].id;
  const salesDb = async () => (await sim.admin(`select app_state->'menus'->0->>'monthlySales' as v from public.stores where owner_id = $1 and store_name = '행복 돈카츠'`, [U1]))[0].v;
  await nav(p1, '#/my/settings');
  await expectText(p1, '#team-body', /아직 함께 쓰는 직원이 없어요/, '주인: 가게·직원 칸');
  await p1.click('#invite-editor');
  await p1.waitForSelector('#invite-code');
  const code = await textOf(p1, '#invite-code');
  check('초대 코드 10자리 (헷갈리는 글자 없음)', code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  await p1.keyboard.press('Escape');
  await p1.waitForFunction(() => !document.querySelector('.sheet'));
  await expectText(p1, '#invite-list', new RegExp(code + '[\\s\\S]*고치기 권한'), '안 쓴 초대 코드 목록');
  const d4 = await deviceContext('기기4');
  const p4 = d4.p;
  await p4.goto(BASE + '#/my/home');
  await kakaoLogin(p4, U3);
  await expectText(p4, '#join-h', '직원으로 초대받았나요?', '첫 화면에 초대 코드 넣는 칸');
  await p4.fill('#join-code', 'AAAAA-BBBBB');
  await p4.click('#join-form button[type="submit"]');
  await expectText(p4, '#e-joinCode', /초대 코드가 맞지 않거나/, '틀린 코드 안내');
  await p4.fill('#join-code', code.toLowerCase().replace('-', ' '));
  await p4.click('#join-form button[type="submit"]');
  await expectText(p4, '#main h1', '행복 돈카츠', '직원: 주인 가게로 들어옴 (소문자·띄어쓰기도 됨)');
  await toastHas(p4, /행복 돈카츠’에 고치기 권한으로 들어왔어요/, '들어온 안내');
  check('홈에 함께 쓰는 가게 표시', await textOf(p4, '#main'), /함께 쓰는 가게 · 고치기 권한/);
  check('로그인하며 생긴 빈 가게는 지움', (await sim.admin('select count(*)::int as n from public.stores where owner_id = $1', [U3]))[0].n, 0);
  await nav(p4, '#/my/menu/' + menu1);
  await p4.fill('#sales-input', '270');
  await waitSaved(p4, '직원이 고친 내용 저장');
  check('DB에 직원이 고친 판매량', await salesDb(), '270');
  await nav(p1, '#/my/menu/' + menu1);
  await p1.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expectEval(p1, () => document.querySelector('#sales-input') && document.querySelector('#sales-input').value, null, '270', '주인 화면에 직원이 고친 내용 불러옴');

  // 덮어쓰기 경고: 직원이 먼저 저장한 뒤 주인이 옛 화면에서 고침
  await p4.fill('#sales-input', '280');
  await waitSaved(p4, '직원 280 저장');
  await p1.fill('#sales-input', '290');
  await expectText(p1, '.sheet', /다른 사람이 먼저 이 가게를 고쳤어요/, '주인: 덮어쓰기 경고');
  await expectText(p1, '[data-save-chip]', '다른 사람이 먼저 고침 · 확인', '저장 표시도 경고');
  check('그사이 DB는 직원 값 그대로', await salesDb(), '280');
  await p1.getByRole('button', { name: '다른 사람 것 불러오기' }).click();
  await expectEval(p1, () => document.querySelector('#sales-input').value, null, '280', '다른 사람 것 불러오기 → 280');
  await p4.fill('#sales-input', '300');
  await waitSaved(p4, '직원 300 저장');
  await p1.fill('#sales-input', '310');
  await expectText(p1, '.sheet', /다른 사람이 먼저 이 가게를 고쳤어요/, '다시 경고');
  await p1.getByRole('button', { name: '내 것으로 덮어쓰기' }).click();
  await waitSaved(p1, '내 것으로 덮어쓰기 → 저장됨');
  check('DB 310', await salesDb(), '310');
  await p4.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expectEval(p4, () => document.querySelector('#sales-input').value, null, '310', '직원 화면도 새 값 불러옴');

  // 권한을 보기만으로
  await nav(p1, '#/my/settings');
  await expectText(p1, '#member-list', /테스트 사장님/, '함께 쓰는 직원 목록');
  check('쓴 초대 코드는 목록에서 빠짐', await p1.locator('#invite-list').count(), 0);
  await p1.selectOption('#member-list select', 'viewer');
  await toastHas(p1, /권한을 보기만으로 바꿨어요/, '권한 바꿈 안내');
  await p1.setViewportSize({ width: 360, height: 740 });
  const wide = async () => p1.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth || [...document.querySelectorAll('#team *')].some(e => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1));
  check('360px: 가게·직원 칸 넘치지 않음', await wide(), false);
  await p1.click('#invite-viewer');
  await p1.waitForSelector('#invite-code');
  check('360px: 초대 코드 화면 넘치지 않음', await p1.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth || document.querySelector('#invite-code').scrollWidth > document.querySelector('#invite-code').clientWidth), false);
  await p1.keyboard.press('Escape');
  await p1.waitForFunction(() => !document.querySelector('.sheet'));
  await p1.locator('#invite-list').getByRole('button', { name: /초대 코드 지우기/ }).click();
  await expectEval(p1, () => document.querySelectorAll('#invite-list').length, null, 0, '초대 코드 지우기');
  await p1.setViewportSize({ width: 390, height: 844 });
  await p4.reload();
  await expectText(p4, '#viewer-banner', /보기만 할 수 있는 가게예요/, '보기만 직원: 안내 띠');
  check('보기만 직원에게는 ‘내 구매가 수정’ 없음', await p4.locator('.ing-edit').count(), 0);
  await p4.fill('#sales-input', '999');
  await toastHas(p4, /보기만 할 수 있는 가게예요/, '고치려 하면 안내');
  await expectEval(p4, () => document.querySelector('#sales-input').value, null, '310', '화면 값도 원래대로');
  const direct = await p4.evaluate(() => window.__lwMock({ kind: 'query', token: window.__LW_DEBUG__.Account.uid, q: { table: 'stores', kind: 'update', values: { store_name: '해킹' }, filters: [['id', window.__LW_DEBUG__.Account.store.id]], cols: 'id' } }));
  check('보기만 직원이 직접 고쳐도 서버가 막음 (0행)', direct.data, []);
  check('DB 그대로', await salesDb(), '310');
  await nav(p4, '#/my/settings');
  check('가게 이름 칸 잠김', await p4.isDisabled('#store-name'), true);
  check('동의는 주인만', await textOf(p4, '#consent-h + p'), /가게 주인만/);
  await p4.click('#leave-store-btn');
  await p4.click('.sheet [data-act="confirm-yes"]');
  await toastHas(p4, /가게에서 나왔어요/, '직원: 가게에서 나가기');
  await expectText(p4, '#main h1', '가게 이름이 무엇인가요?', '나가면 내 새 가게로');
  await d4.c.close();

  // 2호점
  await nav(p1, '#/my/home');
  await nav(p1, '#/my/settings');
  await expectText(p1, '#team-body', /아직 함께 쓰는 직원이 없어요/, '직원이 나가면 주인 목록에서도 빠짐');
  await p1.click('#new-store-btn');
  await p1.fill('#ns-name', '행복 돈카츠 2호점');
  await p1.click('#new-store-form button[type="submit"]');
  await expectText(p1, '#main h1', '행복 돈카츠 2호점', '새 가게(2호점)로 바뀜');
  await toastHas(p1, /2호점’을 만들었어요/, '만들기 안내');
  check('2호점은 빈 상태', await textOf(p1, '#main'), /첫 메뉴를 등록해 볼까요\?/);
  check('DB에 가게 2개', (await sim.admin('select count(*)::int as n from public.stores where owner_id = $1', [U1]))[0].n, 2);
  await p1.reload();
  await expectText(p1, '#main h1', '행복 돈카츠 2호점', '새로고침해도 고른 가게 그대로');
  await p1.getByRole('link', { name: '가게 바꾸기' }).click();
  await p1.locator('#store-list li', { hasText: /^행복 돈카츠주인/ }).getByRole('button', { name: '이 가게로 바꾸기' }).click();
  await expectText(p1, '#main h1', '행복 돈카츠', '1호점으로 바꾸기');
  check('1호점 데이터 그대로', await textOf(p1, '#main'), /메뉴 2개/);
  await nav(p1, '#/my/settings');
  await p1.locator('#store-list li', { hasText: '2호점' }).getByRole('button', { name: '이 가게로 바꾸기' }).click();
  await expectText(p1, '#main h1', '행복 돈카츠 2호점', '다시 2호점');
  await nav(p1, '#/my/settings');
  await p1.click('#delete-store-btn');
  await expectText(p1, '.sheet', /되돌릴 수 없어요/, '가게 삭제 확인');
  await p1.click('.sheet [data-act="confirm-yes"]');
  await expectText(p1, '#main h1', '행복 돈카츠', '삭제 후 남은 가게로');
  check('DB에 가게 1개', (await sim.admin('select count(*)::int as n from public.stores where owner_id = $1', [U1]))[0].n, 1);
  await nav(p2, '#/my/settings');
  await p2.click('#team details summary');
  await p2.fill('#join-code', code);
  await p2.click('#join-form button[type="submit"]');
  await expectText(p2, '#e-joinCode', /초대 코드가 맞지 않거나/, '이미 쓴 초대 코드는 다시 못 씀');
  check('U2는 자기 가게 그대로', await textOf(p2, '#cur-store-name'), '치즈 하우스');

  section('B9. 회원 탈퇴');
  await nav(p2, '#/my/settings');
  await p2.click('#withdraw-btn');
  await expectText(p2, '.sheet', /내가 주인인 가게 1개\(치즈 하우스\)/, '탈퇴 창: 지워질 가게 안내');
  await p2.fill('#withdraw-confirm', '네');
  await p2.click('#withdraw-form button[type="submit"]');
  await expectText(p2, '#e-withdrawConfirm', /‘탈퇴’라고 적어 주세요/, '확인 글자가 다르면 안 함');
  check('아직 계정 그대로', (await sim.admin('select count(*)::int as n from auth.users where id = $1', [U2]))[0].n, 1);
  await p2.fill('#withdraw-confirm', '탈퇴');
  await p2.click('#withdraw-form button[type="submit"]');
  await p2.waitForFunction(() => location.hash === '#/welcome');
  await toastHas(p2, /탈퇴했어요/, '탈퇴 안내');
  check('DB: 계정 지워짐', (await sim.admin('select count(*)::int as n from auth.users where id = $1', [U2]))[0].n, 0);
  check('DB: 가게 지워짐', (await sim.admin('select count(*)::int as n from public.stores where owner_id = $1', [U2]))[0].n, 0);
  check('기기에 가게 캐시·로그인 정보 없음', await p2.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('lw.acct') || k.startsWith('lw.store') || k.startsWith('lw-auth'))), []);
  check('다른 계정(U1) 가게는 그대로', (await sim.admin('select count(*)::int as n from public.stores where owner_id = $1', [U1]))[0].n, 1);

  section('B10. 업종 고르고 내 가게 시작 → 예시 채우기 · 업종 바꾸기 · 예시 지우기');
  const U5 = '55555555-5555-4555-8555-555555555555';
  const d5 = await deviceContext('기기5');
  const p5 = d5.p;
  await p5.goto(BASE);
  await p5.click('#pick-cafe');
  await p5.waitForFunction(() => location.hash === '#/demo/menu/demo-americano');
  await p5.getByRole('button', { name: '내 가게 시작하기' }).first().click();
  await kakaoLogin(p5, U5);
  await expectText(p5, '#main h1', '가게 이름이 무엇인가요?', '내 가게 등록');
  check('첫 화면에서 고른 업종(카페)이 미리 선택됨 · 예시 채우기 켜짐', [await p5.isChecked('#setup-ind-cafe'), await p5.isChecked('#setup-starter')], [true, true]);
  await p5.fill('#setup-name', '동네 카페');
  await p5.getByRole('button', { name: '다음' }).click();
  await expectText(p5, '#main h1', '동네 카페', '홈');
  await toastHas(p5, /카페 예시 메뉴 4개를 넣어 두었어요/, '예시 채움 안내');
  await expectText(p5, '#starter-note', /예시로 넣은 메뉴 4개[\s\S]*다른 가게 평균에 들어가지 않아요/, '예시 안내와 집계 제외 안내');
  check('카페 홈 큰 카드', await p5.$$eval('#home-grid .hc-title', els => els.map(e => e.textContent)), ['메뉴 원가', '손익분기점', '재료 관리', '직접 만든 재료']);
  check('내 가게 더보기에는 직원 초대 포함', await p5.locator('#home-more [data-more="team"]').count(), 1);
  await p5.click('#search-btn');
  await p5.fill('#gs-input', '알바');
  check('내 가게 찾기: 알바 → 직원 초대', await p5.$$eval('#gs-results .gs-item .li-title', els => els.map(e => e.textContent.trim())), ['직원 초대·여러 가게']);
  await p5.goBack();
  await p5.waitForFunction(() => location.hash === '#/my/home');
  await waitSaved(p5);
  const cafeDb = async () => (await sim.admin(`select app_state from public.stores where owner_id = $1`, [U5]))[0].app_state;
  let st5 = await cafeDb();
  check('DB: 업종 cafe · 예시 메뉴 4개(starter) · 판매량 비움', [st5.industry, st5.menus.length, st5.menus.every(m => m.starter === true && m.monthlySales === null)], ['cafe', 4, true]);
  check('DB: 예시 재료는 추정가', st5.ingredients.every(i => i.priceKind === 'estimate' && i.starter === true), true);
  await nav(p5, '#/my/menus');
  check('메뉴 목록에 예시 표시', await p5.locator('#menu-list .badge-est', { hasText: '예시' }).count(), 4);
  const amId = st5.menus.find(m => m.name === '아메리카노').id;
  await nav(p5, '#/my/menu/' + amId + '/edit');
  await p5.fill('#mf-price', '4500');
  await p5.getByRole('button', { name: '바꾼 내용 저장하기' }).click();
  await p5.waitForFunction(id => location.hash === '#/my/menu/' + id, amId);
  await waitSaved(p5);
  st5 = await cafeDb();
  check('고쳐 저장한 메뉴는 예시 표시가 빠짐', st5.menus.find(m => m.id === amId).starter, undefined);
  await nav(p5, '#/my/home');
  await expectText(p5, '#starter-note', /예시로 넣은 메뉴 3개/, '남은 예시 3개');

  await nav(p5, '#/my/settings');
  check('설정: 업종 카페', await p5.isChecked('#set-ind-cafe'), true);
  await p5.check('#set-ind-bunsik');
  await toastHas(p5, /업종을 분식으로 바꿨어요/, '내 가게는 바로 바뀜');
  await expectText(p5, '#add-starter', '분식 예시 메뉴·재료 넣기', '바꾼 업종의 예시 넣기 버튼');
  const amCost = async () => { await nav(p5, '#/my/menu/' + amId); return textOf(p5, '#v-cost'); };
  const amBefore = await amCost();
  await nav(p5, '#/my/settings');
  await p5.click('#add-starter');
  await expectText(p5, '.sheet', /지금 있는 메뉴의 원가는 바뀌지 않아요/, '넣기 전 확인');
  await p5.getByRole('button', { name: '넣기' }).click();
  await toastHas(p5, /예시 메뉴 3개, 재료 \d+개를 넣었어요/, '분식 예시 넣음');
  await waitSaved(p5);
  st5 = await cafeDb();
  check('DB: 업종 bunsik · 메뉴 7개', [st5.industry, st5.menus.length], ['bunsik', 7]);
  check('계란은 이름이 같아도 한 번만', st5.ingredients.filter(i => i.name === '계란').length, 1);
  check('있던 메뉴(아메리카노) 원가 그대로', await amCost(), amBefore);
  await nav(p5, '#/my/menu/new');
  check('새 메뉴: 분식 → 대분류 분식·목표 35%', [await p5.inputValue('#mf-major'), await p5.inputValue('#mf-target')], ['분식', '35']);

  await nav(p5, '#/my/home');
  await expectText(p5, '#starter-note', /예시로 넣은 메뉴 6개/, '예시 6개');
  await p5.getByRole('button', { name: '예시 모두 지우기' }).click();
  await expectText(p5, '.sheet', /고쳐서 저장한 메뉴와 그 메뉴가 쓰는 재료는 남아요/, '지우기 전 확인');
  await p5.getByRole('button', { name: '지우기' }).click();
  await toastHas(p5, /예시 메뉴를 지웠어요/, '예시 지움');
  check('예시 안내 사라짐', await p5.locator('#starter-note').count(), 0);
  await waitSaved(p5);
  st5 = await cafeDb();
  check('DB: 고쳐 저장한 아메리카노만 남음', st5.menus.map(m => m.name), ['아메리카노']);
  check('DB: 아메리카노가 쓰는 재료만 남음', st5.ingredients.map(i => i.name).sort(), ['얼음', '원두']);
  check('DB: 아메리카노에 드는 컵 값은 남기고, 쓰는 메뉴가 없는 예시 공통 비용(분식)은 지움', st5.commonCosts.map(x => x.label), ['컵·뚜껑·빨대']);
  check('아메리카노 원가 그대로', await amCost(), amBefore);
  await d5.c.close();

  section('B7. 카카오 공급자가 꺼져 있을 때');
  kakaoEnabled = false;
  const d3 = await deviceContext('기기3');
  await d3.p.goto(BASE + '#/my/home');
  await expectText(d3.p, '#main', /카카오 로그인이 아직 켜지지 않았어요/, 'Supabase Kakao 꺼짐 안내');
  check('예시 가게로 안내', await d3.p.getByRole('button', { name: '예시 가게 둘러보기' }).isVisible(), true);
  kakaoEnabled = true;
  await d3.c.close();
  await d1.c.close();
  await d2.c.close();
  await sim.close();

  /* =====================================================================
     C. 실제 supabase-js(jsDelivr + SRI) 로드와 카카오 요청 주소
     ===================================================================== */
  section('C. 실제 supabase-js 불러오기 (SRI 무결성 검사)');
  const rc = await browser.newContext(ctxOpts);
  await rc.addInitScript(openMenuMore);
  await rc.addInitScript(u => { window.__LW_CONFIG__ = { SUPABASE_URL: u, SUPABASE_ANON_KEY: 'sb_publishable_mock' }; }, MOCK_URL);
  await rc.route(MOCK_URL + '/**', supabaseRoute);
  const rp = await rc.newPage();
  watch(rp, '실제 라이브러리');
  await rp.goto(BASE + '#/my/home');
  await rp.waitForFunction(() => { const b = document.querySelector('[data-act="kakao-login"]'); return b && !b.disabled; }, null, { timeout: 20000 });
  check('CDN 스크립트 integrity 속성', await rp.evaluate(() => { const s = document.querySelector('script[src*="supabase-js"]'); return !!(s && s.integrity && s.crossOrigin === 'anonymous'); }), true);
  check('SRI 통과 후 createClient 사용 가능', await rp.evaluate(() => typeof (window.supabase && window.supabase.createClient)), 'function');
  await rp.getByRole('button', { name: '카카오로 시작하기' }).click();
  await rp.waitForURL(/\/auth\/v1\/authorize/, { timeout: 15000 });
  const az = new URL(authorizeHits[authorizeHits.length - 1] || rp.url());
  check('카카오 인증 요청: provider=kakao', az.searchParams.get('provider'), 'kakao');
  check('카카오 인증 요청: 돌아올 주소', az.searchParams.get('redirect_to'), BASE);
  check('카카오 인증 요청: PKCE 사용', az.searchParams.get('code_challenge_method'), /^s256$/i);
  await rc.close();
} catch (e) {
  fail++;
  failures.push('예외: ' + e.message);
  console.log('\n  ✘ 테스트 중 예외:', e.stack || e.message);
} finally {
  await browser.close();
  server.close();
}

section('페이지 오류(콘솔 error·예외)');
check('예상하지 못한 페이지 오류 없음', pageErrors, []);
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
if (failures.length) console.log('실패 항목:\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
