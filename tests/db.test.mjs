// supabase/schema.sql 검증: PGlite(브라우저·Node용 PostgreSQL)로 실제 SQL을 실행합니다.
// Supabase의 auth 스키마·역할(anon, authenticated, service_role)과 기본 권한을 흉내 낸 뒤
// RLS(소유자만), 집계 전용 함수(가게별 동일 비중), 제외 규칙, 동의 철회, 조사 기록 연결을 확인합니다.
// 실행: node db.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(path.join(here, '..', 'supabase', 'schema.sql'), 'utf8');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const norm = v => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v);
  const ok = JSON.stringify(norm(actual)) === JSON.stringify(norm(expected));
  if (ok) { pass++; console.log(`  ✔ ${name} → ${JSON.stringify(actual)}`); }
  else { fail++; console.log(`  ✘ ${name}: 기대 ${JSON.stringify(expected)}, 실제 ${JSON.stringify(actual)}`); }
}
function section(t) { console.log(`\n■ ${t}`); }

const db = new PGlite();

/* ---------- Supabase 흉내: 역할·auth 스키마·기본 권한 ---------- */
await db.exec(`
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    ), '')::uuid
  $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  -- Supabase는 public 스키마의 새 테이블·함수에 anon/authenticated 권한을 기본으로 줍니다.
  -- schema.sql의 revoke가 실제로 막는지 보려고 같은 기본 권한을 걸어 둡니다.
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`);

section('스키마 설치 (두 번 실행해도 안전한지)');
await db.exec(schemaSql);
await db.exec(schemaSql);
// 평균 계산식 자체를 1~2곳으로 검증하려고 최소 가게 수를 잠시 1로 낮춤 (실제 규칙 3곳은 9번에서 검증)
const setMinStores = n => db.exec(`create or replace function private.peer_min_stores() returns integer language sql immutable set search_path = '' as $$ select ${n} $$`);
await setMinStores(1);
check('schema.sql 2회 실행 성공', true, true);

const U = {
  a: '00000000-0000-4000-8000-00000000000a',
  b: '00000000-0000-4000-8000-00000000000b',
  me: '00000000-0000-4000-8000-0000000000cc',
  demo: '00000000-0000-4000-8000-00000000000d',
  inc: '00000000-0000-4000-8000-00000000000e',
  s1: '00000000-0000-4000-8000-0000000000f1'
};
for (const id of Object.values(U)) await db.query('insert into auth.users(id) values ($1)', [id]);

async function asUser(uid) {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid || '']);
  await db.exec(uid ? 'set role authenticated' : 'set role anon');
}
async function asAdmin() {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
}
async function tryQuery(sql, params) {
  try { const r = await db.query(sql, params); return { ok: true, rows: r.rows, affected: r.affectedRows }; }
  catch (e) { return { ok: false, error: e.message }; }
}

/* 앱 state(JSON) 만들기: 재료 "개당 1,000원"과 "등심 1kg 12,000원" */
function appState(menus) {
  return {
    storeName: '비밀 가게 이름',
    ingredients: [
      { id: 'unit', name: '비밀 재료', price: 1000, packSize: 1, packUnit: '개', packCount: 1 },
      { id: 'pork', name: '돼지 등심', price: 12000, packSize: 1, packUnit: 'kg', packCount: 1 },
      { id: 'oil', name: '튀김유', price: 72000, packSize: 18, packUnit: 'L' }
    ],
    menus: menus.map((m, i) => ({ id: 'm' + i, name: m.name, price: m.price, major: m.major, minor: m.minor, items: m.items || [], costMode: m.costMode, quickCost: m.quickCost }))
  };
}
// 판매가 10,000원에 "개당 1,000원" 재료 n개 → 원가율 n×10%
const rateMenu = (name, pct, minor = '돈카츠류', major = '일식') =>
  ({ name, price: 10000, major, minor, items: [{ ingId: 'unit', qty: pct / 10, unit: '개' }] });

async function createStore(uid, menus, consent) {
  await asUser(uid);
  const r = await db.query(
    'insert into public.stores (store_name, app_state, share_consent) values ($1, $2, $3) returning id',
    ['가게', JSON.stringify(appState(menus)), consent]);
  return r.rows[0].id;
}
async function peer(uid, major, minor) {
  await asUser(uid);
  const r = await db.query('select * from public.get_peer_average($1, $2)', [major, minor ?? null]);
  const row = r.rows[0];
  return { scope: row.scope, stores: row.store_count, avg: row.average_rate === null ? null : Math.round(Number(row.average_rate) * 100) / 100 };
}

/* ---------- 1. RLS: 내 가게는 소유자만 ---------- */
section('1. 소유자별 접근 정책(RLS)');
// A: 30%, 50% (돈카츠류) / B: 등심 150g, 판매가 3,000원 → 1,800 ÷ 3,000 = 60%
const storeA = await createStore(U.a, [rateMenu('로스카츠', 30), rateMenu('히레카츠', 50)], true);
const storeB = await createStore(U.b, [{ name: '로스카츠', price: 3000, major: '일식', minor: '돈카츠류', items: [{ ingId: 'pork', qty: 150, unit: 'g' }] }], true);
// 나: 원가율 90%짜리 돈카츠 (동의 켬) → 내 평균에는 포함되면 안 됨
await createStore(U.me, [rateMenu('로스카츠', 90)], true);

await asUser(U.a);
check('A는 자기 가게 1행만 보임', (await db.query('select id from public.stores')).rows.length, 1);
check('A가 B 가게를 id로 조회 → 0행', (await db.query('select id from public.stores where id = $1', [storeB])).rows.length, 0);
check('A가 B 가게 수정 → 0행 변경', (await tryQuery('update public.stores set store_name = $1 where id = $2', ['해킹', storeB])).affected, 0);
check('A가 B 가게 삭제 → 0행 삭제', (await tryQuery('delete from public.stores where id = $1', [storeB])).affected, 0);
check('A가 다른 계정 소유로 가게 추가 → RLS가 거부',
  /row-level security/.test((await tryQuery('insert into public.stores (owner_id) values ($1)', [U.demo])).error || ''), true);
check('계정당 가게 1개 (두 번째 추가 거부)', (await tryQuery('insert into public.stores (store_name) values ($1)', ['둘째'])).ok, false);
await db.query('update public.stores set owner_id = $1, survey_store_key = $2, is_demo = true where id = $3', [U.b, 'S999', storeA]);
await asAdmin();
const guarded = (await db.query('select owner_id, survey_store_key, is_demo from public.stores where id = $1', [storeA])).rows[0];
check('사용자가 owner_id를 바꿔도 그대로', guarded.owner_id, U.a);
check('사용자가 survey_store_key를 바꿔도 그대로', guarded.survey_store_key, null);
check('사용자가 is_demo를 바꿔도 그대로', guarded.is_demo, false);

await asUser(null);
check('로그인 안 한 사용자(anon): 가게 조회 불가', (await tryQuery('select * from public.stores')).ok, false);
check('anon: 집계 함수 호출 불가', (await tryQuery(`select * from public.get_peer_average('일식', '돈카츠류')`)).ok, false);
await asUser(U.a);
check('로그인 사용자: 팀 조사 기록 직접 조회 불가', (await tryQuery('select * from public.survey_records')).ok, false);
check('로그인 사용자: 내부 집계 뷰 직접 조회 불가', (await tryQuery('select * from private.peer_menu_rates')).ok, false);
check('로그인 사용자: 팀 조사 기록 추가 불가', (await tryQuery(`insert into public.survey_records (surveyed_on, source, store_key, menu_name, major_category, minor_category, menu_price, ingredient_cost) values ('2026-01-01','x','S1','x','일식','돈카츠류',1,1)`)).ok, false);

/* ---------- 2. 가게별 동일 비중 평균 ---------- */
section('2. 다른 가게 평균 (A 30%·50% → 40, B 60% → 60, 최종 50)');
const cols = (await asUser(U.me), await db.query(`select * from public.get_peer_average('일식', '돈카츠류')`)).fields.map(f => f.name);
check('집계 결과 열은 범위·가게 수·평균뿐 (이름·레시피·구매가 없음)', cols, ['scope', 'store_count', 'average_rate']);
check('나(90%)를 뺀 돈카츠류 평균', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 50 });
check('A가 보면 자기 가게 빼고 B(60)·나(90) → 2곳 75%', await peer(U.a, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 75 });

section('3. 제외 규칙: 시연 가게·미완성 메뉴');
const storeDemo = await createStore(U.demo, [rateMenu('로스카츠', 99)], true);
await asAdmin();
await db.query('update public.stores set is_demo = true where id = $1', [storeDemo]);
check('관리자가 시연 가게로 지정 → 제외', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 50 });
await createStore(U.inc, [
  { name: '판매가 없음', price: '', major: '일식', minor: '돈카츠류', items: [{ ingId: 'unit', qty: 9, unit: '개' }] },
  { name: '단위 불일치', price: 10000, major: '일식', minor: '돈카츠류', items: [{ ingId: 'pork', qty: 100, unit: 'mL' }] },
  { name: '재료 없음', price: 10000, major: '일식', minor: '돈카츠류', items: [] },
  { name: '없는 재료', price: 10000, major: '일식', minor: '돈카츠류', items: [{ ingId: 'nope', qty: 1, unit: '개' }] },
  { name: '총액 0원', price: 10000, major: '일식', minor: '돈카츠류', costMode: 'quick', quickCost: 0 },
  { name: '총액 비움', price: 10000, major: '일식', minor: '돈카츠류', costMode: 'quick', quickCost: null }
], true);
check('미완성 메뉴만 있는 가게 → 가게 수에 안 들어감', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 50 });

section('4. 동의 철회');
await asUser(U.b);
await db.query('update public.stores set share_consent = false');
check('B가 동의 철회 → 다음 집계부터 제외 (A만 40%)', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 1, avg: 40 });
await asAdmin();
check('철회 시각 기록', (await db.query('select consent_updated_at is not null as v from public.stores where id = $1', [storeB])).rows[0].v, true);
await asUser(U.b);
await db.query('update public.stores set share_consent = true');
check('다시 동의 → 다시 포함', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 50 });
check('동의하지 않아도 평균 보기는 가능 (B 철회 상태에서 B가 조회 → A 40·나 90)', await (async () => {
  await asUser(U.b); await db.query('update public.stores set share_consent = false');
  const r = await peer(U.b, '일식', '돈카츠류');
  await asUser(U.b); await db.query('update public.stores set share_consent = true');
  return r;
})(), { scope: 'minor', stores: 2, avg: 65 });

section('5. 0곳·1곳·여러 곳, 소분류 → 대분류');
check('우동류: 0곳', await peer(U.me, '일식', '우동류'), { scope: 'minor', stores: 0, avg: null });
check('냉면류: 0곳', await peer(U.me, '한식', '냉면류'), { scope: 'minor', stores: 0, avg: null });
await asUser(U.a);
await db.query(`update public.stores set app_state = $1`, [JSON.stringify(appState([rateMenu('로스카츠', 30), rateMenu('히레카츠', 50), rateMenu('냉모밀', 20, '우동류')]))]);
check('A에 우동류 20% 추가 → 우동류 1곳', await peer(U.me, '일식', '우동류'), { scope: 'minor', stores: 1, avg: 20 });
check('돈카츠류는 그대로 2곳 50%', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 2, avg: 50 });
// 일식 전체: A = (30+50+20)/3 = 33.33…, B = 60 → (33.33…+60)/2 = 46.67
check('일식 전체로 넓히면 1)~3) 다시 계산 → 2곳 46.67%', await peer(U.me, '일식', null), { scope: 'major', stores: 2, avg: 46.67 });

section('5-1. 재료비 총액만 적은 메뉴(빠른 입력)');
await asUser(U.inc);
await db.query('update public.stores set app_state = $1', [JSON.stringify(appState([
  { name: '돼지국밥', price: 9000, major: '한식', minor: '국밥류', costMode: 'quick', quickCost: 3600, items: [{ ingId: 'unit', qty: 9, unit: '개' }] }
]))]);
// 총액 모드는 items를 무시하고 quickCost로 계산 → 3,600 ÷ 9,000 = 40%
check('총액 3,600원·판매가 9,000원 → 국밥류 1곳 40%', await peer(U.me, '한식', '국밥류'), { scope: 'minor', stores: 1, avg: 40 });

section('6. 팀 조사 기록과 가입 가게 연결');
await asAdmin();
await db.exec(`
  insert into public.survey_records (surveyed_on, source, store_key, menu_name, major_category, minor_category, menu_price, ingredient_cost, price_basis, cost_basis, is_demo) values
  ('2024-01-10', '매장 메뉴판', 'S001', '로스 카츠', '일식', '돈카츠류', 10000, 7000, '메뉴판', '공개 시세 추정', false),
  ('2024-01-10', '매장 메뉴판', 'S002', '로스카츠',  '일식', '돈카츠류', 10000, 4500, '메뉴판', '공개 시세 추정', false),
  ('2024-01-10', '시연', 'S900', '로스카츠', '일식', '돈카츠류', 10000, 9900, null, null, true),
  ('2024-01-10', '가격 미확인', 'S901', '로스카츠', '일식', '돈카츠류', null, 3000, null, null, false);
`);
// 조사 가게: S001(70%), S002(45%), 시연 S900·미완성 S901은 제외 → A 40, B 60, S001 70, S002 45
check('조사 기록 포함 → 4곳 (A 40, B 60, S001 70, S002 45)', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 4, avg: 53.75 });
// S001 조사 가게 사장님이 가입(U.s1) → 앱에서 로스카츠 30%로 확인
const storeS1 = await createStore(U.s1, [rateMenu('로스카츠', 30)], true);
check('연결 전: 가입 가게와 조사 기록이 따로 셈 → 5곳', (await peer(U.me, '일식', '돈카츠류')).stores, 5);
await asAdmin();
await db.query('update public.stores set survey_store_key = $1 where id = $2', ['S001', storeS1]);
// 연결 후: S001 = 같은 가게 1곳, 같은 메뉴(로스카츠)는 최신값 30% (조사 1월 < 앱 저장 시각)
check('연결 후: 같은 가게로 1곳, 같은 메뉴는 최신 확인값(30%) → 4곳 43.75%', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 4, avg: 43.75 });
check('연결된 가게 본인이 보면 자기(S001) 조사 기록도 제외 → A 40·B 60·S002 45·나 90 = 4곳 58.75%', await peer(U.s1, '일식', '돈카츠류'), { scope: 'minor', stores: 4, avg: 58.75 });
await asUser(U.s1);
await db.query('update public.stores set share_consent = false');
// 동의 철회해도 팀 조사 기록(공개 조사)은 남음 → S001 = 70%
check('연결 가게가 동의 철회 → 앱 데이터 빠지고 팀 조사값(70%)만', await peer(U.me, '일식', '돈카츠류'), { scope: 'minor', stores: 4, avg: 53.75 });

section('7. 계정 삭제');
await asAdmin();
await db.query('delete from auth.users where id = $1', [U.inc]);
check('계정 삭제 시 가게도 함께 삭제', (await db.query('select count(*)::int as n from public.stores where owner_id = $1', [U.inc])).rows[0].n, 0);

section('8. 조사 기록 CSV 템플릿');
await asAdmin();
const dataDir = path.join(here, '..', 'data');
const header = readFileSync(path.join(dataDir, 'survey_template.csv'), 'utf8').trim().split(',');
const tableCols = (await db.query(`select column_name from information_schema.columns
  where table_schema = 'public' and table_name = 'survey_records' and column_name not in ('id', 'created_at')
  order by ordinal_position`)).rows.map(r => r.column_name);
check('템플릿 열 = survey_records 입력 열 (순서 포함)', header, tableCols);
const exampleRows = readFileSync(path.join(dataDir, 'survey_example.csv'), 'utf8').trim().split(/\r?\n/).slice(1).map(l => l.split(','));
for (const r of exampleRows) {
  await db.query(`insert into public.survey_records (${header.join(', ')}) values (${header.map((_, i) => '$' + (i + 1)).join(', ')})`, r.map(v => (v === '' ? null : v)));
}
check('연습용 CSV 3행 가져오기', (await db.query(`select count(*)::int as n from public.survey_records where store_key like 'DEMO-%'`)).rows[0].n, 3);
check('연습용 행(is_demo=true)은 집계에서 제외 → 냉면류 0곳 그대로', await peer(U.me, '한식', '냉면류'), { scope: 'minor', stores: 0, avg: null });

section('9. 보안: 최소 가게 수·원가율 범위·데이터 크기');
await asUser(U.a);
await db.query('update public.stores set app_state = $1', [JSON.stringify(appState([rateMenu('로스카츠', 30), rateMenu('히레카츠', 50), rateMenu('돼지국밥', 40, '국밥류', '한식'), rateMenu('조작 메뉴', 900, '국밥류', '한식')]))]);
check('원가율 900% 같은 엉터리 값은 집계 제외 (국밥 40%만)', await peer(U.me, '한식', '국밥류'), { scope: 'minor', stores: 1, avg: 40 });
await asAdmin();
await db.exec(schemaSql); // 실제 규칙(최소 3곳)으로 되돌림
const many = await peer(U.me, '일식', '돈카츠류');
check('3곳 이상이면 평균 보임', many.stores >= 3 && many.avg !== null, true);
check('1곳이면 가게 수만, 평균은 숨김', await peer(U.me, '한식', '국밥류'), { scope: 'minor', stores: 1, avg: null });
await asUser(U.a);
const big = await tryQuery('update public.stores set app_state = $1', [JSON.stringify({ junk: 'x'.repeat(1100000) })]);
check('1MB 넘는 데이터 저장 거부', /app_state_size_limit/.test(big.error || ''), true);
check('보통 크기는 저장됨', (await tryQuery('update public.stores set app_state = $1', [JSON.stringify(appState([rateMenu('로스카츠', 30)]))])).ok, true);
check('로그인 사용자는 내부 설정 함수 호출 불가', (await tryQuery('select private.peer_min_stores()')).ok, false);
await asUser(null);
check('anon도 내부 설정 함수 호출 불가', (await tryQuery('select private.peer_min_stores()')).ok, false);

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
await db.close();
process.exit(fail ? 1 : 0);
