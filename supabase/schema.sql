-- =====================================================================
-- 우리 가게 원가 계산기 · Supabase 데이터베이스 초기화
-- 팀 Last Dance (연성대학교 경영학과·유통물류과)
--
-- 사용법: Supabase 대시보드 → SQL Editor → 이 파일 전체를 붙여 넣고 Run.
--        여러 번 실행해도 안전하도록(idempotent) 작성했습니다.
--
-- 구성
--   public.stores          : 계정(카카오 로그인)별 가게 1개. 앱 데이터 전체를 app_state(JSON)로 저장
--   public.survey_records  : 팀이 실제로 조사한 비교 기록 (관리자만 입력)
--   private.peer_menu_rates: 비교 집계용 내부 뷰 (API로 노출되지 않음)
--   public.get_peer_average: 다른 가게 평균만 돌려주는 집계 전용 함수
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. 내부 전용 스키마 (Supabase API에 노출되지 않음)
-- ---------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema private from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on schema private from authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1. 가게 (계정당 1개)
-- ---------------------------------------------------------------------
create table if not exists public.stores (
  id                  uuid primary key default gen_random_uuid(),
  owner_id            uuid not null unique default auth.uid()
                      references auth.users (id) on delete cascade,
  store_name          text not null default '',
  -- 메뉴·재료·구매처 기록·고정비·영업일수·판매량을 담은 앱 데이터 (index.html의 state 구조)
  app_state           jsonb not null default '{}'::jsonb,
  -- 내 가게 데이터 제공 동의 (기본값: 꺼짐). '다른 가게 평균 보기'와는 별개 설정
  share_consent       boolean not null default false,
  consent_updated_at  timestamptz,
  -- 팀이 조사한 가게가 가입했을 때 관리자가 지정하는 공통 식별자 (예: S001). 사용자는 바꿀 수 없음
  survey_store_key    text unique,
  -- 시연·테스트용 가게 표시 (관리자만 지정). 집계에서 항상 제외
  is_demo             boolean not null default false,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint app_state_is_object check (jsonb_typeof(app_state) = 'object')
);

-- 가게 데이터 1개 크기 제한 (저장 공간 남용 방지): 약 1MB. 메뉴 수백 개를 넣어도 수십 KB 수준
alter table public.stores drop constraint if exists app_state_size_limit;
alter table public.stores add constraint app_state_size_limit
  check (octet_length(app_state::text) <= 1000000);

comment on table  public.stores is '계정별 가게 데이터. 소유자만 읽고 수정(RLS).';
comment on column public.stores.share_consent is '내 가게 데이터 제공 동의. 꺼져 있으면 다른 가게 평균 집계에서 제외.';
comment on column public.stores.survey_store_key is '팀 조사 기록(survey_records.store_key)과 같은 가게임을 연결하는 공통 식별자. 관리자만 지정.';

-- 사용자가 바꾸면 안 되는 칸을 보호하고, 시각을 서버 기준으로 기록
create or replace function private.stores_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  is_api_user boolean := current_user in ('anon', 'authenticated');
begin
  if tg_op = 'INSERT' then
    if is_api_user then
      new.survey_store_key := null;
      new.is_demo := false;
    end if;
    new.created_at := now();
    if new.share_consent then
      new.consent_updated_at := now();
    else
      new.consent_updated_at := null;
    end if;
  else
    if is_api_user then
      new.owner_id := old.owner_id;
      new.survey_store_key := old.survey_store_key;
      new.is_demo := old.is_demo;
    end if;
    new.created_at := old.created_at;
    if new.share_consent is distinct from old.share_consent then
      new.consent_updated_at := now();
    else
      new.consent_updated_at := old.consent_updated_at;
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists stores_before_write on public.stores;
create trigger stores_before_write
  before insert or update on public.stores
  for each row execute function private.stores_before_write();

-- RLS: 내 가게는 소유자만 읽고 수정
alter table public.stores enable row level security;

drop policy if exists "stores: 소유자 조회" on public.stores;
drop policy if exists "stores: 소유자 추가" on public.stores;
drop policy if exists "stores: 소유자 수정" on public.stores;
drop policy if exists "stores: 소유자 삭제" on public.stores;

create policy "stores: 소유자 조회" on public.stores
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy "stores: 소유자 추가" on public.stores
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

create policy "stores: 소유자 수정" on public.stores
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

create policy "stores: 소유자 삭제" on public.stores
  for delete to authenticated
  using (owner_id = (select auth.uid()));

revoke all on table public.stores from anon;
grant select, insert, update, delete on table public.stores to authenticated;

-- ---------------------------------------------------------------------
-- 2. 팀 조사 기록 (관리자만 입력: SQL Editor 또는 Table Editor의 CSV 가져오기)
--    템플릿: data/survey_template.csv
-- ---------------------------------------------------------------------
create table if not exists public.survey_records (
  id               bigint generated always as identity primary key,
  surveyed_on      date not null,                 -- 조사일
  source           text not null,                 -- 출처 (예: 매장 방문·메뉴판, 배달앱 메뉴 화면)
  store_key        text not null,                 -- 가게 식별자 (예: S001). 가게 이름은 넣지 않음
  menu_name        text not null,                 -- 메뉴 이름
  major_category   text not null,                 -- 대분류 (한식·분식·일식·중식·양식·디저트·기타)
  minor_category   text not null,                 -- 소분류 (예: 돈카츠류)
  menu_price       numeric(12, 2),                -- 판매가(원)
  ingredient_cost  numeric(12, 2),                -- 한 그릇 재료비(원). 공개 시세 추정 또는 사장님 제공
  price_basis      text,                          -- 판매가 근거 (예: 2026-11-02 메뉴판 사진)
  cost_basis       text,                          -- 재료비 근거 (예: 2026-11 공개 도매 시세로 추정)
  surveyor         text,                          -- 조사자
  note             text,
  is_demo          boolean not null default false, -- 시연·테스트 행 표시. 집계에서 항상 제외
  created_at       timestamptz not null default now(),
  constraint survey_price_nonneg check (menu_price is null or menu_price >= 0),
  constraint survey_cost_nonneg  check (ingredient_cost is null or ingredient_cost >= 0),
  constraint survey_unique_row unique (store_key, menu_name, surveyed_on)
);

comment on table public.survey_records is '팀이 실제로 조사한 비교 기록. 일반 사용자는 읽을 수 없고, 집계 결과(가게 수·평균)만 제공됨.';

create index if not exists survey_records_category_idx
  on public.survey_records (major_category, minor_category);
create index if not exists survey_records_store_idx
  on public.survey_records (store_key);

alter table public.survey_records enable row level security;
-- 정책을 만들지 않음 → anon·authenticated는 직접 읽기/쓰기 불가 (관리자·service_role만 가능)
revoke all on table public.survey_records from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. 원가 계산 도우미 (앱의 계산식과 동일)
--    재료 기준 단가 = 산 가격 ÷ (포장당 내용량 × 단위 환산 × 포장 수)
--    재료별 한 그릇 비용 = 기준 단가 × 한 그릇 사용량(기준 단위)
--    원가율 = 한 그릇 원가 ÷ 판매가 × 100
-- ---------------------------------------------------------------------
create or replace function private.safe_num(t text)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
begin
  if t is null or btrim(t) = '' then
    return null;
  end if;
  return t::numeric;
exception when others then
  return null;
end;
$$;

create or replace function private.unit_factor(u text)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case u
    when 'g'  then 1
    when 'kg' then 1000
    when 'mL' then 1
    when 'L'  then 1000
    when '개' then 1
    else null
  end::numeric
$$;

create or replace function private.unit_dim(u text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when u in ('g', 'kg') then 'weight'
    when u in ('mL', 'L') then 'volume'
    when u = '개'         then 'count'
    else null
  end
$$;

-- 같은 메뉴인지 판단할 때 쓰는 이름 정규화 (공백 제거·소문자)
create or replace function private.norm_name(t text)
returns text
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(lower(coalesce(t, '')), '\s+', '', 'g')
$$;

create or replace function private.json_array(j jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end
$$;

-- ---------------------------------------------------------------------
-- 4. 비교 집계용 내부 뷰: 메뉴 1개 = 1행
--    - 앱 데이터: 데이터 제공에 동의한 가게만 (동의 철회 시 즉시 제외)
--    - 팀 조사 기록: survey_records
--    가게 식별: 조사된 가게가 가입해 survey_store_key가 연결되면 같은 store_key로 묶임
-- ---------------------------------------------------------------------
-- 다른 가게 평균을 보여 주는 최소 가게 수: 이보다 적으면 평균을 숨김(한 가게 원가율이 그대로 드러나지 않게)
create or replace function private.peer_min_stores()
returns integer
language sql
immutable
set search_path = ''
as $$ select 3 $$;

-- 집계에 넣는 원가율 범위: 0% 초과 ~ 150% 이하 (엉터리 값으로 평균을 흔드는 것을 막음)
create or replace function private.peer_max_rate()
returns numeric
language sql
immutable
set search_path = ''
as $$ select 150::numeric $$;

create or replace view private.peer_menu_rates as
with consenting as (
  select s.id, s.owner_id, s.is_demo, s.updated_at, s.app_state,
         coalesce(s.survey_store_key, 'app:' || s.id::text) as store_key
  from public.stores s
  where s.share_consent
),
menus as (
  select c.id as store_id, c.store_key, c.is_demo, c.updated_at, c.app_state,
         m.value as menu
  from consenting c
  cross join lateral jsonb_array_elements(private.json_array(c.app_state -> 'menus')) as m(value)
),
lines as (
  select mn.store_id,
         mn.menu ->> 'id' as menu_id,
         n.price, n.base_qty, n.use_qty, n.same_dim,
         (n.price > 0 and n.base_qty > 0 and n.use_qty > 0 and coalesce(n.same_dim, false)) as ok
  from menus mn
  cross join lateral jsonb_array_elements(private.json_array(mn.menu -> 'items')) as it(value)
  left join lateral (
    select i.value
    from jsonb_array_elements(private.json_array(mn.app_state -> 'ingredients')) as i(value)
    where i.value ->> 'id' = it.value ->> 'ingId'
    limit 1
  ) as ing on true
  cross join lateral (
    select
      private.safe_num(ing.value ->> 'price') as price,
      private.safe_num(ing.value ->> 'packSize')
        * private.unit_factor(ing.value ->> 'packUnit')
        * coalesce(private.safe_num(ing.value ->> 'packCount'), 1) as base_qty,
      private.safe_num(it.value ->> 'qty') * private.unit_factor(it.value ->> 'unit') as use_qty,
      private.unit_dim(ing.value ->> 'packUnit') = private.unit_dim(it.value ->> 'unit') as same_dim
  ) as n
),
line_sums as (
  select store_id, menu_id,
         count(*) as line_count,
         bool_and(ok) as all_ok,
         sum(case when ok then price * use_qty / base_qty else 0 end) as cost
  from lines
  group by store_id, menu_id
),
app_rows as (
  select mn.store_key,
         'app'::text as source,
         private.norm_name(mn.menu ->> 'name') as menu_norm,
         mn.menu ->> 'major' as major,
         mn.menu ->> 'minor' as minor,
         private.safe_num(mn.menu ->> 'price') as price,
         -- costMode = 'quick': 재료별로 나누지 않고 한 그릇 재료비 총액(quickCost)만 적은 메뉴
         case when mn.menu ->> 'costMode' = 'quick'
              then private.safe_num(mn.menu ->> 'quickCost')
              else ls.cost end as cost,
         mn.updated_at as confirmed_at,
         mn.is_demo,
         (coalesce(private.safe_num(mn.menu ->> 'price'), 0) > 0
           and case when mn.menu ->> 'costMode' = 'quick'
                    then coalesce(private.safe_num(mn.menu ->> 'quickCost'), 0) > 0
                    else coalesce(ls.line_count, 0) > 0 and coalesce(ls.all_ok, false) end
           and coalesce(mn.menu ->> 'name', '') <> ''
           and coalesce(mn.menu ->> 'major', '') <> ''
           and coalesce(mn.menu ->> 'minor', '') <> '') as is_complete
  from menus mn
  left join line_sums ls
    on ls.store_id = mn.store_id and ls.menu_id = mn.menu ->> 'id'
),
survey_rows as (
  select r.store_key,
         'survey'::text as source,
         private.norm_name(r.menu_name) as menu_norm,
         r.major_category as major,
         r.minor_category as minor,
         r.menu_price as price,
         r.ingredient_cost as cost,
         r.surveyed_on::timestamptz as confirmed_at,
         r.is_demo,
         (coalesce(r.menu_price, 0) > 0 and coalesce(r.ingredient_cost, 0) > 0) as is_complete
  from public.survey_records r
)
select store_key, source, menu_norm, major, minor, confirmed_at, is_demo, is_complete,
       case when is_complete then cost / price * 100 end as cost_rate
from app_rows
union all
select store_key, source, menu_norm, major, minor, confirmed_at, is_demo, is_complete,
       case when is_complete then cost / price * 100 end as cost_rate
from survey_rows;

revoke all on private.peer_menu_rates from public;

-- ---------------------------------------------------------------------
-- 5. 집계 전용 조회: 다른 가게 평균 원가율
--    1) 선택한 분류의 메뉴 중 내 가게·시연 데이터·미완성 메뉴 제외
--    2) 같은 가게·같은 메뉴는 가장 최근에 확인한 값만 사용
--    3) 가게별로 원가율을 산술평균
--    4) 가게별 평균을 다시 산술평균 (가게마다 같은 비중)
--    5) 원가율 0% 이하·150% 초과는 제외, 가게가 3곳 미만이면 평균은 숨김(가게 수만 반환)
--    반환: 범위, 가게 수, 평균 원가율(%) — 가게 이름·레시피·재료 구매가는 반환하지 않음
-- ---------------------------------------------------------------------
drop function if exists public.get_peer_average(text, text);
create function public.get_peer_average(p_major text, p_minor text default null)
returns table (scope text, store_count integer, average_rate numeric)
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select coalesce(s.survey_store_key, 'app:' || s.id::text) as store_key
    from public.stores s
    where s.owner_id = auth.uid()
  ),
  candidates as (
    select r.*
    from private.peer_menu_rates r
    where r.is_complete
      and not r.is_demo
      and r.cost_rate is not null
      and r.cost_rate > 0
      and r.cost_rate <= private.peer_max_rate()
      and not exists (select 1 from me where me.store_key = r.store_key)
  ),
  latest as (
    select distinct on (c.store_key, c.menu_norm) c.*
    from candidates c
    order by c.store_key, c.menu_norm, c.confirmed_at desc, c.source asc
  ),
  scoped as (
    select l.*
    from latest l
    where l.major = p_major
      and (p_minor is null or l.minor = p_minor)
  ),
  per_store as (
    select s.store_key, avg(s.cost_rate) as store_avg
    from scoped s
    group by s.store_key
  )
  -- 가게 수는 그대로 알려 주고, 최소 가게 수보다 적으면 평균은 null
  select case when p_minor is null then 'major' else 'minor' end,
         count(*)::integer,
         case when count(*) >= private.peer_min_stores() then avg(per_store.store_avg) end
  from per_store
$$;

comment on function public.get_peer_average(text, text) is
  '다른 가게 평균 원가율(가게별 동일 비중). 로그인한 사용자만 호출 가능. 개별 가게 정보는 반환하지 않음.';

revoke all on function public.get_peer_average(text, text) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.get_peer_average(text, text) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.get_peer_average(text, text) to authenticated';
  end if;
end $$;

-- 끝. 확인: select * from public.get_peer_average('일식', '돈카츠류');  (SQL Editor에서는 '내 가게' 제외 없이 계산됨)
