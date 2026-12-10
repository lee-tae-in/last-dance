-- =====================================================================
-- 우리 가게 원가 계산기 · Supabase 데이터베이스 초기화
-- 팀 Last Dance (연성대학교 경영학과·유통물류과)
--
-- 사용법: Supabase 대시보드 → SQL Editor → 이 파일 전체를 붙여 넣고 Run.
--        여러 번 실행해도 안전하도록(idempotent) 작성했습니다.
--
-- 구성
--   public.stores          : 가게. 앱 데이터 전체를 app_state(JSON)로 저장. 한 계정이 여러 가게(2호점 등)를 만들 수 있음
--   public.store_members   : 초대받은 직원 (고치기 editor / 보기만 viewer)
--   public.store_invites   : 직원 초대 코드 (7일 동안 한 번만 쓸 수 있음. API로 직접 읽을 수 없음)
--   public.survey_records  : 팀이 실제로 조사한 비교 기록 (관리자만 입력)
--   private.peer_menu_rates: 비교 집계용 내부 뷰 (API로 노출되지 않음)
--   public.get_peer_average: 다른 가게 평균만 돌려주는 집계 전용 함수
--   public.delete_my_account: 회원 탈퇴 (내 계정과 내가 주인인 가게 삭제)
--   public.keep_alive      : 무료 플랜 일시 정지를 막는 아주 작은 함수 (GitHub Actions가 3일마다 호출)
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
-- 1. 가게 (한 계정이 여러 개 만들 수 있음, 직원은 초대 코드로 함께 씀)
-- ---------------------------------------------------------------------
create table if not exists public.stores (
  id                  uuid primary key default gen_random_uuid(),
  owner_id            uuid not null default auth.uid()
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

-- 예전 '계정당 가게 1개' 제약을 풀고(2호점), 소유자로 찾는 색인만 둠
alter table public.stores drop constraint if exists stores_owner_id_key;
create index if not exists stores_owner_idx on public.stores (owner_id);

comment on table  public.stores is '가게 데이터. 소유자와 초대받은 직원만 읽고, 소유자와 고치기 권한 직원만 수정(RLS).';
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
      -- 한 계정이 만들 수 있는 가게: 5개까지 (저장 공간 남용 방지)
      if (select count(*) from public.stores s where s.owner_id = new.owner_id) >= 5 then
        raise exception '가게는 한 계정에 5개까지 만들 수 있어요' using errcode = 'check_violation';
      end if;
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
      -- 데이터 제공 동의는 가게 주인만 바꿀 수 있음 (직원이 바꿔도 그대로)
      if old.owner_id is distinct from auth.uid() then
        new.share_consent := old.share_consent;
      end if;
    end if;
    new.created_at := old.created_at;
    if new.share_consent is distinct from old.share_consent then
      new.consent_updated_at := now();
    else
      new.consent_updated_at := old.consent_updated_at;
    end if;
  end if;
  -- 밀리초까지만 기록: 앱이 '마지막으로 본 시각'과 같을 때만 저장(덮어쓰기 경고)할 때 정확히 비교하려고
  new.updated_at := date_trunc('milliseconds', clock_timestamp());
  return new;
end;
$$;

drop trigger if exists stores_before_write on public.stores;
create trigger stores_before_write
  before insert or update on public.stores
  for each row execute function private.stores_before_write();

-- ---------------------------------------------------------------------
-- 1-1. 직원 (가게 주인이 초대 코드로 초대. 고치기 editor / 보기만 viewer)
-- ---------------------------------------------------------------------
create table if not exists public.store_members (
  store_id     uuid not null references public.stores (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  role         text not null check (role in ('editor', 'viewer')),
  member_name  text not null default '' check (char_length(member_name) <= 30),
  created_at   timestamptz not null default now(),
  primary key (store_id, user_id)
);
create index if not exists store_members_user_idx on public.store_members (user_id);
comment on table public.store_members is '가게를 함께 쓰는 직원. 본인 행만 직접 읽을 수 있고, 추가·변경은 초대 함수로만.';

alter table public.store_members enable row level security;
drop policy if exists "store_members: 본인 조회" on public.store_members;
create policy "store_members: 본인 조회" on public.store_members
  for select to authenticated
  using (user_id = (select auth.uid()));
revoke all on table public.store_members from anon, authenticated;
grant select on table public.store_members to authenticated;

-- 초대 코드: 7일 동안 한 번만 쓸 수 있음. 정책이 없어 API로 직접 읽거나 쓸 수 없음 (함수로만)
create table if not exists public.store_invites (
  code         text primary key,
  store_id     uuid not null references public.stores (id) on delete cascade,
  role         text not null check (role in ('editor', 'viewer')),
  created_by   uuid not null references auth.users (id) on delete cascade,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '7 days',
  used_by      uuid references auth.users (id) on delete set null,
  used_at      timestamptz
);
create index if not exists store_invites_store_idx on public.store_invites (store_id);
alter table public.store_invites enable row level security;
revoke all on table public.store_invites from anon, authenticated;

-- RLS: 가게는 소유자와 직원이 읽고, 소유자와 '고치기' 직원이 수정, 추가·삭제는 소유자만
alter table public.stores enable row level security;

drop policy if exists "stores: 소유자 조회" on public.stores;
drop policy if exists "stores: 소유자 추가" on public.stores;
drop policy if exists "stores: 소유자 수정" on public.stores;
drop policy if exists "stores: 소유자 삭제" on public.stores;
drop policy if exists "stores: 소유자·직원 조회" on public.stores;
drop policy if exists "stores: 소유자·고치기 직원 수정" on public.stores;

create policy "stores: 소유자·직원 조회" on public.stores
  for select to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (select 1 from public.store_members m where m.store_id = stores.id and m.user_id = (select auth.uid()))
  );

create policy "stores: 소유자 추가" on public.stores
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

create policy "stores: 소유자·고치기 직원 수정" on public.stores
  for update to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (select 1 from public.store_members m where m.store_id = stores.id and m.user_id = (select auth.uid()) and m.role = 'editor')
  )
  with check (
    owner_id = (select auth.uid())
    or exists (select 1 from public.store_members m where m.store_id = stores.id and m.user_id = (select auth.uid()) and m.role = 'editor')
  );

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
  -- 업종 예시로 넣고 사장님이 아직 고쳐 저장하지 않은 메뉴(starter=true)는 집계에서 뺌
  where coalesce(m.value ->> 'starter', '') <> 'true'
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
    -- 내 가게: 내가 주인인 가게와 직원으로 들어간 가게 모두 제외
    select coalesce(s.survey_store_key, 'app:' || s.id::text) as store_key
    from public.stores s
    where s.owner_id = auth.uid()
       or exists (select 1 from public.store_members m where m.store_id = s.id and m.user_id = auth.uid())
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

-- ---------------------------------------------------------------------
-- 6. 여러 가게·직원 초대 함수 (로그인한 사용자만)
-- ---------------------------------------------------------------------
-- 내가 열 수 있는 가게 목록: 내가 주인인 가게 + 직원으로 들어간 가게
drop function if exists public.my_stores();
create function public.my_stores()
returns table (id uuid, store_name text, role text, updated_at timestamptz, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select x.id, x.store_name, x.role, x.updated_at, x.created_at from (
    select s.id, s.store_name, 'owner'::text as role, s.updated_at, s.created_at
    from public.stores s
    where s.owner_id = auth.uid()
    union all
    select s.id, s.store_name, m.role, s.updated_at, s.created_at
    from public.store_members m
    join public.stores s on s.id = m.store_id
    where m.user_id = auth.uid() and s.owner_id is distinct from auth.uid()
  ) x
  order by (x.role = 'owner') desc, x.created_at
$$;

-- 초대 코드 만들기 (가게 주인만). 헷갈리는 글자(0·O·1·I)를 뺀 10자리, 7일 동안 한 번만
drop function if exists public.create_store_invite(uuid, text);
create function public.create_store_invite(p_store uuid, p_role text)
returns table (code text, role text, expires_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  -- gen_random_uuid()의 바이트 중 버전·변형 표시가 없는(완전히 무작위인) 자리만 사용
  pos constant int[] := array[0, 1, 2, 3, 4, 5, 16, 17, 18, 19];
  b bytea;
  v_code text;
  v_exp timestamptz;
  i int;
begin
  if auth.uid() is null then
    raise exception '로그인이 필요해요' using errcode = '42501';
  end if;
  if p_role is null or p_role not in ('editor', 'viewer') then
    raise exception '권한은 editor(고치기) 또는 viewer(보기만)만 고를 수 있어요' using errcode = '22023';
  end if;
  if not exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid()) then
    raise exception '가게 주인만 직원을 초대할 수 있어요' using errcode = '42501';
  end if;
  delete from public.store_invites x where x.store_id = p_store and (x.expires_at < now() or x.used_at is not null);
  if (select count(*) from public.store_invites x where x.store_id = p_store) >= 20 then
    raise exception '아직 쓰지 않은 초대 코드가 너무 많아요. 안 쓰는 코드를 지운 뒤 다시 만들어 주세요' using errcode = 'check_violation';
  end if;
  loop
    b := decode(replace(gen_random_uuid()::text, '-', ''), 'hex') || decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    v_code := '';
    for i in 1..10 loop
      v_code := v_code || substr(alphabet, (get_byte(b, pos[i]) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.store_invites x where x.code = v_code);
  end loop;
  insert into public.store_invites (code, store_id, role, created_by)
  values (v_code, p_store, p_role, auth.uid())
  returning store_invites.expires_at into v_exp;
  return query select v_code, p_role, v_exp;
end;
$$;

-- 초대 코드로 가게에 들어가기. 코드가 없거나 기한이 지났거나 이미 썼으면 같은 오류(어느 쪽인지 알려 주지 않음)
drop function if exists public.accept_store_invite(text, text);
create function public.accept_store_invite(p_code text, p_name text default '')
returns table (store_id uuid, role text, store_name text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v public.store_invites%rowtype;
begin
  if auth.uid() is null then
    raise exception '로그인이 필요해요' using errcode = '42501';
  end if;
  select * into v from public.store_invites x where x.code = v_code for update;
  if not found or v.used_at is not null or v.expires_at < now() then
    raise exception '초대 코드가 맞지 않거나 기한(7일)이 지났어요' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.stores s where s.id = v.store_id and s.owner_id = auth.uid()) then
    raise exception '내 가게의 초대 코드예요. 직원에게 보내 주세요' using errcode = '22023';
  end if;
  insert into public.store_members as m (store_id, user_id, role, member_name)
  values (v.store_id, auth.uid(), v.role, left(btrim(coalesce(p_name, '')), 30))
  on conflict (store_id, user_id) do update set role = excluded.role, member_name = excluded.member_name;
  update public.store_invites x set used_by = auth.uid(), used_at = now() where x.code = v.code;
  return query select s.id, v.role, s.store_name from public.stores s where s.id = v.store_id;
end;
$$;

-- 직원 목록 (가게 주인만)
drop function if exists public.store_member_list(uuid);
create function public.store_member_list(p_store uuid)
returns table (user_id uuid, member_name text, role text, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select m.user_id, m.member_name, m.role, m.created_at
  from public.store_members m
  where m.store_id = p_store
    and exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid())
  order by m.created_at
$$;

-- 아직 쓰지 않은 초대 코드 (가게 주인만)
drop function if exists public.store_invite_list(uuid);
create function public.store_invite_list(p_store uuid)
returns table (code text, role text, expires_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select x.code, x.role, x.expires_at
  from public.store_invites x
  where x.store_id = p_store and x.used_at is null and x.expires_at >= now()
    and exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid())
  order by x.created_at
$$;

-- 초대 코드 지우기 (가게 주인만)
drop function if exists public.cancel_store_invite(uuid, text);
create function public.cancel_store_invite(p_store uuid, p_code text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid()) then
    raise exception '가게 주인만 초대 코드를 지울 수 있어요' using errcode = '42501';
  end if;
  delete from public.store_invites x where x.store_id = p_store and x.code = p_code;
end;
$$;

-- 직원 권한 바꾸기 (가게 주인만)
drop function if exists public.set_store_member_role(uuid, uuid, text);
create function public.set_store_member_role(p_store uuid, p_user uuid, p_role text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_role is null or p_role not in ('editor', 'viewer') then
    raise exception '권한은 editor(고치기) 또는 viewer(보기만)만 고를 수 있어요' using errcode = '22023';
  end if;
  if not exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid()) then
    raise exception '가게 주인만 권한을 바꿀 수 있어요' using errcode = '42501';
  end if;
  update public.store_members m set role = p_role where m.store_id = p_store and m.user_id = p_user;
end;
$$;

-- 직원 내보내기(가게 주인) 또는 스스로 나가기(직원 본인)
drop function if exists public.remove_store_member(uuid, uuid);
create function public.remove_store_member(p_store uuid, p_user uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception '로그인이 필요해요' using errcode = '42501';
  end if;
  if not (p_user = auth.uid() or exists (select 1 from public.stores s where s.id = p_store and s.owner_id = auth.uid())) then
    raise exception '가게 주인만 직원을 내보낼 수 있어요' using errcode = '42501';
  end if;
  delete from public.store_members m where m.store_id = p_store and m.user_id = p_user;
end;
$$;

-- 권한: 로그인한 사용자만 호출 (anon·public 불가)
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.my_stores()',
    'public.create_store_invite(uuid, text)',
    'public.accept_store_invite(text, text)',
    'public.store_member_list(uuid)',
    'public.store_invite_list(uuid)',
    'public.cancel_store_invite(uuid, text)',
    'public.set_store_member_role(uuid, uuid, text)',
    'public.remove_store_member(uuid, uuid)'
  ] loop
    execute 'revoke all on function ' || f || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke all on function ' || f || ' from anon';
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || f || ' to authenticated';
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 7. 회원 탈퇴: 내가 주인인 가게(직원 연결·초대 코드 포함)와 직원 기록을 지우고 내 계정을 지움
--    팀 조사 기록(survey_records)은 앱 계정과 별개라 남음
-- ---------------------------------------------------------------------
drop function if exists public.delete_my_account();
create function public.delete_my_account()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception '로그인이 필요해요' using errcode = '42501';
  end if;
  delete from public.stores s where s.owner_id = v_uid;
  delete from public.store_members m where m.user_id = v_uid;
  delete from auth.users u where u.id = v_uid;
end;
$$;

-- ---------------------------------------------------------------------
-- 8. 무료 플랜 일시 정지 막기: 아무 데이터도 읽거나 바꾸지 않고 1만 돌려줌
-- ---------------------------------------------------------------------
create or replace function public.keep_alive()
returns integer
language sql
stable
set search_path = ''
as $$ select 1 $$;

revoke all on function public.delete_my_account() from public;
revoke all on function public.keep_alive() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.delete_my_account() from anon';
    execute 'grant execute on function public.keep_alive() to anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.delete_my_account() to authenticated';
    execute 'grant execute on function public.keep_alive() to authenticated';
  end if;
end $$;

-- 끝. 확인: select * from public.get_peer_average('일식', '돈카츠류');  (SQL Editor에서는 '내 가게' 제외 없이 계산됨)
