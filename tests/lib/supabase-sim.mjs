// 테스트 전용: Supabase를 흉내 내는 작은 서버 쪽 처리기.
// PGlite에 실제 supabase/schema.sql을 설치하고, 브라우저의 가짜 Supabase 클라이언트가 보낸
// 요청(테이블 조회·추가·수정, 집계 함수 호출)을 "로그인한 사용자(authenticated) 권한"으로 실행합니다.
// 그래서 RLS(소유자만)와 집계 전용 함수가 실제 SQL 그대로 검증됩니다.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const SUPABASE_LIKE_SETUP = `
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
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`;

const STORE_COLS = new Set(['id', 'owner_id', 'store_name', 'app_state', 'share_consent', 'consent_updated_at', 'updated_at', 'created_at']);

// 브라우저가 부를 수 있는 함수와 인자 이름 (PostgREST처럼 이름으로 넘김)
const RPCS = {
  get_peer_average: ['p_major', 'p_minor'],
  my_stores: [],
  create_store_invite: ['p_store', 'p_role'],
  accept_store_invite: ['p_code', 'p_name'],
  store_member_list: ['p_store'],
  store_invite_list: ['p_store'],
  cancel_store_invite: ['p_store', 'p_code'],
  set_store_member_role: ['p_store', 'p_user', 'p_role'],
  remove_store_member: ['p_store', 'p_user'],
  delete_my_account: [],
  keep_alive: []
};
function colList(s) {
  const list = String(s || '*').split(',').map(x => x.trim()).filter(Boolean);
  if (list.length === 1 && list[0] === '*') return '*';
  for (const c of list) if (!STORE_COLS.has(c)) throw new Error('허용하지 않은 열: ' + c);
  return list.map(c => `"${c}"`).join(', ');
}
function plain(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return out;
}

export async function createSupabaseSim(schemaPath) {
  const db = new PGlite();
  await db.exec(SUPABASE_LIKE_SETUP);
  await db.exec(readFileSync(schemaPath, 'utf8'));

  // PGlite는 연결이 하나뿐이라 역할 전환과 쿼리가 섞이지 않게 한 줄로 세웁니다.
  let chain = Promise.resolve();
  const serial = fn => { const p = chain.then(() => fn()); chain = p.catch(() => {}); return p; };

  async function asUser(uid) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid || '']);
    await db.exec(uid ? 'set role authenticated' : 'set role anon');
  }

  async function runQuery(q) {
    if (q.table !== 'stores') throw new Error('지원하지 않는 테이블: ' + q.table);
    const params = [];
    const p = v => { params.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v); return '$' + params.length; };
    const where = (q.filters || []).map(([c, v]) => { colList(c); return `"${c}" = ${p(v)}`; });
    const whereSql = where.length ? ' where ' + where.join(' and ') : '';
    const ret = q.cols ? ' returning ' + colList(q.cols) : '';
    let sql;
    if (q.kind === 'select') sql = `select ${colList(q.cols)} from public.stores${whereSql}`;
    else if (q.kind === 'insert') {
      const keys = Object.keys(q.values);
      keys.forEach(k => colList(k));
      sql = `insert into public.stores (${keys.map(k => `"${k}"`).join(', ')}) values (${keys.map(k => p(q.values[k])).join(', ')})${ret}`;
    } else if (q.kind === 'update') {
      const keys = Object.keys(q.values);
      keys.forEach(k => colList(k));
      sql = `update public.stores set ${keys.map(k => `"${k}" = ${p(q.values[k])}`).join(', ')}${whereSql}${ret}`;
    } else if (q.kind === 'delete') {
      if (!where.length) throw new Error('조건 없는 삭제 금지');
      sql = `delete from public.stores${whereSql}${ret}`;
    } else throw new Error('지원하지 않는 요청: ' + q.kind);
    const rows = (await db.query(sql, params)).rows.map(plain);
    if (q.single === 'single') {
      if (rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
      return { data: rows[0], error: null };
    }
    if (q.single === 'maybe') {
      if (rows.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
      return { data: rows[0] || null, error: null };
    }
    return { data: rows, error: null };
  }

  async function handle(req) {
    return serial(async () => {
      try {
        if (req.kind === 'login') {
          await db.exec('reset role');
          await db.query('insert into auth.users (id) values ($1) on conflict do nothing', [req.uid]);
          return { data: true, error: null };
        }
        await asUser(req.token);
        try {
          if (req.kind === 'query') return await runQuery(req.q);
          if (req.kind === 'rpc') {
            const argNames = RPCS[req.fn];
            if (!argNames) throw new Error('지원하지 않는 함수: ' + req.fn);
            const args = req.args || {};
            const r = await db.query(`select * from public.${req.fn}(${argNames.map((n, i) => `${n} => $${i + 1}`).join(', ')})`, argNames.map(n => args[n] === undefined ? null : args[n]));
            return { data: r.rows.map(plain), error: null };
          }
          throw new Error('알 수 없는 요청');
        } finally {
          await db.exec('reset role');
        }
      } catch (e) {
        return { data: null, error: { code: e.code || 'XX000', message: e.message } };
      }
    });
  }

  async function admin(sql, params) {
    return serial(async () => { await db.exec('reset role'); return (await db.query(sql, params)).rows; });
  }

  return { db, handle, admin, close: () => db.close() };
}
