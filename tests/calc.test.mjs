// 계산 핵심(index.html 안의 <script id="calc-core">)을 그대로 꺼내 검산합니다.
// 실행: node calc.test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
const m = html.match(/<script id="calc-core">([\s\S]*?)<\/script>/);
if (!m) throw new Error('calc-core 스크립트를 찾지 못했어요');
const sandbox = {};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox);
const C = sandbox.CostCalc;

let pass = 0, fail = 0;
function check(name, actual, expected, eps = 1e-9) {
  const ok = (typeof expected === 'number' && typeof actual === 'number')
    ? Math.abs(actual - expected) <= eps
    : JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`  ✔ ${name} → ${JSON.stringify(actual)}`); }
  else { fail++; console.log(`  ✘ ${name}: 기대 ${JSON.stringify(expected)}, 실제 ${JSON.stringify(actual)}`); }
}
function section(t) { console.log(`\n■ ${t}`); }

/* 1. 등심 1kg 12,000원, 한 그릇 150g → 1,800원 */
section('1. 재료 한 그릇 비용');
const deungsim = { id: 'i1', name: '돼지 등심', price: 12000, packSize: 1, packUnit: 'kg', packCount: 1 };
check('등심 단가(원/g)', C.unitPrice(deungsim), 12);
check('등심 150g 비용', C.lineCost({ ingId: 'i1', qty: 150, unit: 'g' }, deungsim).cost, 1800);
check('같은 재료 0.15kg로 입력해도', C.lineCost({ ingId: 'i1', qty: 0.15, unit: 'kg' }, deungsim).cost, 1800);
check('포장 크기×포장 수 (1kg×2봉 8,000원 → 원/g)', C.unitPrice({ price: 8000, packSize: 1, packUnit: 'kg', packCount: 2 }), 4);
check('L↔mL (18L 72,000원, 100mL)', C.lineCost({ qty: 100, unit: 'mL' }, { price: 72000, packSize: 18, packUnit: 'L' }).cost, 400);
check('개수는 개 그대로 (30개 9,000원, 1개)', C.lineCost({ qty: 1, unit: '개' }, { price: 9000, packSize: 30, packUnit: '개' }).cost, 300);
check('무게↔부피는 환산 안 함', C.lineCost({ qty: 100, unit: 'mL' }, deungsim).ok, false);
check('무게↔개수도 환산 안 함', C.lineCost({ qty: 1, unit: '개' }, deungsim).ok, false);
check('100g당 비교가', C.comparePrice(deungsim).value, 1200);
check('입력값 "12,000원" 해석', C.num('12,000원'), 12000);

/* 메뉴 원가·원가율·남는 금액 */
section('메뉴 원가 공식');
const ingMap = C.indexById([deungsim, { id: 'i2', name: '쌀', price: 60000, packSize: 20, packUnit: 'kg' }]);
const menu = { name: '테스트', price: 8000, items: [{ ingId: 'i1', qty: 150, unit: 'g' }, { ingId: 'i2', qty: 130, unit: 'g' }] };
const mc = C.menuCost(menu, ingMap);
check('원가 = 1,800 + 390', mc.cost, 2190);
check('원가율 = 원가 ÷ 판매가 × 100', mc.rate, 27.375);
check('남는 금액 = 판매가 − 원가', mc.margin, 5810);
check('완성 메뉴', mc.complete, true);
const over = C.menuCost({ name: '적자', price: 1000, items: [{ ingId: 'i1', qty: 150, unit: 'g' }] }, ingMap);
check('원가율 100% 초과도 실제 값', over.rate, 180);
check('남는 금액 음수도 실제 값', over.margin, -800);
check('화면 표시: 음수 금액', C.fmtWon(over.margin), '−800원');
check('화면 표시: 원가율 반올림', C.fmtPct(27.375), '27.4%');
const quick = C.menuCost({ name: '국밥', price: 9000, costMode: 'quick', quickCost: '3,600', items: menu.items }, ingMap);
check('총액만 적기: 원가 = 적은 총액 (재료 목록 무시)', [quick.cost, quick.rate, quick.margin, quick.complete, quick.lines.length], [3600, 40, 5400, true, 0]);
const quickEmpty = C.menuCost({ name: '국밥', price: 9000, costMode: 'quick', quickCost: '' }, ingMap);
check('총액 비어 있으면 미완성', [quickEmpty.complete, quickEmpty.issues], [false, ['한 그릇 재료비를 적어 주세요']]);

/* 2. 구매처: 1kg 10,000원, 월 250그릇 → 월 75,000원 절감 */
section('2. 구매처 변경 절감액');
const menus = [{ id: 'm1', name: '로스카츠', price: 8000, salesMode: 'monthly', monthlySales: 250, items: [{ ingId: 'i1', qty: 150, unit: 'g' }] }];
const cand = { price: 10000, packSize: 1, packUnit: 'kg', packCount: 1 };
const imp = C.quoteImpact(deungsim, cand, menus, 30);
check('현재 단가(원/g)', imp.currentUnit, 12);
check('후보 단가(원/g)', imp.candidateUnit, 10);
check('미리보기 중 한 그릇 비용은 그대로', imp.perMenu[0].costBefore, 1800);
check('적용하면 한 그릇 비용', imp.perMenu[0].costAfter, 1500);
check('월 절감액 = (12−10) × 150 × 250', imp.total, 75000);
const after = { ...deungsim, price: 10000, packSize: 1, packUnit: 'kg', packCount: 1 };
check('새 가격 적용 후 재계산 1,500원', C.lineCost({ qty: 150, unit: 'g' }, after).cost, 1500);
const pricier = C.quoteImpact(deungsim, { price: 13000, packSize: 1, packUnit: 'kg' }, menus, 30);
check('후보가 더 비싸면 음수(월 증가)', pricier.total, -37500);
const noSales = C.quoteImpact(deungsim, cand, [{ ...menus[0], monthlySales: '' }], 30);
check('판매량 없으면 합계 없음(판매량 입력 필요)', noSales.total, null);
check('판매량 없는 메뉴 목록', noSales.missing.length, 1);
const daily = C.quoteImpact(deungsim, cand, [{ ...menus[0], salesMode: 'daily', dailySales: 10 }], 25);
check('하루 10그릇 × 25일', daily.total, 2 * 150 * 250);
const partial = C.quoteImpact(deungsim, cand, [menus[0], { id: 'm2', name: '히레', items: [{ ingId: 'i1', qty: 100, unit: 'g' }] }], 30);
check('일부 메뉴만 판매량 있을 때 포함된 메뉴 수', partial.included.length, 1);
check('일부 메뉴만 판매량 있을 때 합계', partial.total, 75000);
const twoPack = C.quoteImpact(deungsim, { price: 23000, packSize: 2, packUnit: 'kg' }, menus, 30);
check('2kg 23,000원 후보 → 11.5원/g, 월 18,750원', twoPack.total, 18750);

/* 3. 가게 동일 비중 평균 */
section('3. 다른 가게 평균 (가게마다 같은 비중)');
const recs = [
  { storeKey: 'A', menuKey: '로스카츠', major: '일식', minor: '돈카츠류', rate: 30 },
  { storeKey: 'A', menuKey: '히레카츠', major: '일식', minor: '돈카츠류', rate: 50 },
  { storeKey: 'B', menuKey: '로스카츠', major: '일식', minor: '돈카츠류', rate: 60 }
];
const pa = C.peerAverage(recs, { major: '일식', minor: '돈카츠류' });
check('A 가게 평균', pa.perStore.find(p => p.storeKey === 'A').average, 40);
check('B 가게 평균', pa.perStore.find(p => p.storeKey === 'B').average, 60);
check('최종 평균 (40+60)/2', pa.average, 50);
check('비교 가게 수', pa.storeCount, 2);
check('(참고) 메뉴 단순평균이었다면 46.67 → 사용 안 함', Math.round((30 + 50 + 60) / 3 * 100) / 100, 46.67);
check('내 가게 제외', C.peerAverage(recs, { major: '일식', minor: '돈카츠류', excludeStoreKey: 'B' }).average, 40);
check('내 가게 제외 후 가게 수', C.peerAverage(recs, { major: '일식', minor: '돈카츠류', excludeStoreKey: 'B' }).storeCount, 1);
check('시연 데이터 제외', C.peerAverage([...recs, { storeKey: 'D', menuKey: 'x', major: '일식', minor: '돈카츠류', rate: 99, isDemo: true }], { major: '일식', minor: '돈카츠류' }).average, 50);
check('미완성 메뉴 제외', C.peerAverage([...recs, { storeKey: 'E', menuKey: 'x', major: '일식', minor: '돈카츠류', rate: 99, complete: false }], { major: '일식', minor: '돈카츠류' }).storeCount, 2);
const few = C.peerAverage(recs, { major: '일식', minor: '돈카츠류', minStores: 3 });
check('최소 가게 수 미만이면 평균 숨김(가게 수는 그대로)', [few.storeCount, few.average], [2, null]);
check('원가율 0% 이하·150% 초과는 제외', C.peerAverage([{ storeKey: 'X', menuKey: 'a', major: '한식', minor: '국밥류', rate: 900 }, { storeKey: 'Y', menuKey: 'a', major: '한식', minor: '국밥류', rate: 0 }, { storeKey: 'Z', menuKey: 'a', major: '한식', minor: '국밥류', rate: 40 }], { major: '한식', minor: '국밥류' }).storeCount, 1);
check('0곳이면 평균 없음', C.peerAverage(recs, { major: '일식', minor: '우동류' }), { storeCount: 0, average: null, perStore: [] });
const wide = C.peerAverage([...recs, { storeKey: 'B', menuKey: '냉모밀', major: '일식', minor: '우동류', rate: 20 }], { major: '일식' });
check('대분류(일식 전체)로 넓히면 B=(60+20)/2=40, 전체 (40+40)/2', wide.average, 40);
const dup = C.peerAverage([
  { storeKey: 'A', menuKey: '로스 카츠', major: '일식', minor: '돈카츠류', rate: 70, confirmedAt: '2026-01-01' },
  { storeKey: 'A', menuKey: '로스카츠', major: '일식', minor: '돈카츠류', rate: 40, confirmedAt: '2026-06-01' }
], { major: '일식', minor: '돈카츠류' });
check('같은 가게·같은 메뉴는 최신 확인값만', dup.average, 40);

section('목표/평균 비교 문장용 차이');
check('42 vs 35 → 7%p 높음', C.compareRate(42, 35), { dir: 'higher', diff: 7 });
check('42 vs 45 → 3%p 낮음', C.compareRate(42, 45), { dir: 'lower', diff: 3 });
check('같으면 same', C.compareRate(35.04, 35), { dir: 'same', diff: 0 });

/* 4. 손익분기점 */
section('4. 손익분기점 (한 메뉴)');
const be = C.breakEven(3000000, 5000, 25);
check('월 필요 그릇 수', be.monthly, 600);
check('하루 필요 그릇 수', be.daily, 24);
check('금액 표시', C.fmtManwon(3000000), '300만 원');
check('금액 표시: 만 원 아래 자리가 있으면 원을 붙여 씀', [C.fmtManwon(2732500), C.fmtManwon(-472500), C.fmtManwon(150002500)], ['273만 2,500원', '−47만 2,500원', '1억 5,000만 2,500원']);
check('남는 금액 0 이하 → 계산 불가 사유', C.breakEven(3000000, -100, 25).reason, 'margin');
check('영업일수 32 → 오류', C.breakEven(3000000, 5000, 32).reason, 'days');
check('영업일수 0 → 오류', C.breakEven(3000000, 5000, 0).reason, 'days');
const tricky = C.breakEven(1000000, 3000, 30);
check('하루 11.11→12그릇 올림, 한 달 본전 333.3→334 (하루 목표 × 30 = 360은 따로)', [tricky.daily, tricky.monthly, tricky.dailyTotal], [12, 334, 360]);
check('각각 계산 후 올림: 하루 11.11→12', tricky.daily, 12);

/* 5. 여러 메뉴 손익분기 */
section('5. 손익분기점 (여러 메뉴 6:4)');
const ratio = C.parseRatio('6:4');
check('비율 6:4 읽기', ratio, [6, 4]);
check('비율 "6 / 4" 읽기', C.parseRatio('6 / 4'), [6, 4]);
const wm = C.weightedMargin([{ margin: 5000, ratio: 6 }, { margin: 3000, ratio: 4 }]);
check('평균 남는 금액 5,000×0.6 + 3,000×0.4', wm.margin, 4200);
check('비율 60:40도 같은 결과', C.weightedMargin([{ margin: 5000, ratio: 60 }, { margin: 3000, ratio: 40 }]).margin, 4200);
const be2 = C.breakEven(3000000, wm.margin, 25);
check('하루 28.57 → 29, 한 달 본전 714.3 → 715, 하루 목표 × 25 = 725', [be2.daily, be2.monthly, be2.dailyTotal], [29, 715, 725]);
check('하루 28.57 → 29', be2.daily, 29);

/* 6. 추천 판매가 */
section('6. 추천 판매가 (목표 원가율을 맞추는 가장 낮은 판매가)');
check('재료비 4,000원 · 목표 35% → 11,428.6 → 100원 단위 올림 11,500원', C.suggestPrice(4000, 35), 11500);
check('11,500원이면 원가율이 목표 이하', 4000 / 11500 * 100 <= 35, true);
check('11,400원이면 목표를 넘음(그래서 11,500원)', 4000 / 11400 * 100 > 35, true);
check('나누어떨어지면 그대로: 4,000원 · 40% → 10,000원', C.suggestPrice(4000, 40), 10000);
check('500원 단위도 가능', C.suggestPrice(4000, 35, 500), 11500);
check('재료비 0원 → 추천 안 함', C.suggestPrice(0, 35), null);
check('목표 0% → 추천 안 함', C.suggestPrice(4000, 0), null);
check('목표 100% 초과 → 추천 안 함', C.suggestPrice(4000, 120), null);

/* 7. 한 달 예상 이익 */
section('7. 한 달 예상 이익');
const pf = C.monthlyProfit([
  { price: 8000, cost: 4000, monthly: 250, complete: true },
  { price: 4000, cost: 1500, monthly: 120, complete: true },
  { price: 9000, cost: 3000, monthly: null, complete: true },
  { price: 9000, cost: 0, monthly: 100, complete: false }
], 3730000);
check('매출 = 8,000×250 + 4,000×120', pf.revenue, 2480000);
check('재료비 = 4,000×250 + 1,500×120', pf.material, 1180000);
check('이익 = (2,480,000 − 1,180,000) − 3,730,000', pf.profit, -2430000);
check('판매량 안 적은 메뉴 1개·계산 덜 된 메뉴 1개는 빠짐', [pf.included.length, pf.noSales.length, pf.incomplete.length], [2, 1, 1]);
check('판매량 0그릇은 포함(이익 0)', C.monthlyProfit([{ price: 8000, cost: 4000, monthly: 0, complete: true }], 0).profit, 0);
check('판매량이 하나도 없으면 계산 안 함', C.monthlyProfit([{ price: 8000, cost: 4000, monthly: null, complete: true }], 100).ok, false);
check('남는 금액 합계 = 고정비이면 이익 0', C.monthlyProfit([{ price: 8000, cost: 3000, monthly: 600, complete: true }], 3000000).profit, 0);

/* 8. 공통 비용 */
section('8. 공통 비용 (그릇당 금액을 재료비에 더함)');
const cmMap = C.indexById([{ id: 'i1', packSize: 1, packUnit: 'kg', packCount: 1, price: 10000 }]);
const cmMenu = { name: '돈카츠', price: 10000, items: [{ ingId: 'i1', qty: 300, unit: 'g' }] };
const noCm = C.menuCost(cmMenu, cmMap);
check('공통 비용 없으면 그대로: 재료비 3,000원 · 30%', [noCm.cost, noCm.rate, noCm.common], [3000, 30, 0]);
const withCm = C.menuCost(cmMenu, cmMap, [{ id: 'c1', label: '튀김유', amount: 300 }, { id: 'c2', label: '기본 반찬', amount: 500 }, { id: 'c3', label: '빈 칸', amount: null }]);
check('재료비 3,000 + 공통 800 = 3,800원', withCm.cost, 3800);
check('원가율 38%, 남는 금액 6,200원', [withCm.rate, withCm.margin], [38, 6200]);
check('재료비만(다른 가게 비교용) 3,000원 · 30%', [withCm.ingCost, withCm.ingRate], [3000, 30]);
check('금액 없는 공통 비용은 빠짐', withCm.commonLines.map(x => x.label), ['튀김유', '기본 반찬']);
const quickCm = C.menuCost({ name: '김밥', price: 4000, costMode: 'quick', quickCost: 1200 }, cmMap, [{ label: '포장 용기', amount: 200 }]);
check('총액만 적은 메뉴에도 더함: 1,200 + 200 = 1,400원 · 35%', [quickCm.cost, quickCm.rate, quickCm.ingCost], [1400, 35, 1200]);

/* 9. 효자 메뉴 나누기 */
section('9. 효자 메뉴 (판매량·남는 금액 평균 기준 4묶음)');
const quad = C.menuQuadrants([
  { key: 'A', margin: 5000, monthly: 300 },  // 많이 팔림 · 많이 남음 → 효자
  { key: 'B', margin: 2000, monthly: 400 },  // 많이 팔림 · 적게 남음
  { key: 'C', margin: 6000, monthly: 50 },   // 덜 팔림 · 많이 남음
  { key: 'D', margin: 1000, monthly: 30 }    // 둘 다 낮음
]);
check('평균 판매량 195그릇 · 평균 남는 금액 3,500원', [quad.avgSales, quad.avgMargin], [195, 3500]);
check('묶음: A 효자 · B 많이 팔림 · C 덜 팔림 · D 점검', Object.fromEntries(quad.items.map(x => [x.key, x.group])), { A: 'star', B: 'volume', C: 'gem', D: 'check' });
check('한 달에 벌어 주는 돈 순서: A 150만 · B 80만 · C 30만 · D 3만', quad.items.map(x => [x.key, x.earn]), [['A', 1500000], ['B', 800000], ['C', 300000], ['D', 30000]]);
check('남는 금액 0원 이하는 많이 팔려도 점검', C.menuQuadrants([{ key: 'X', margin: -100, monthly: 500 }, { key: 'Y', margin: 3000, monthly: 10 }]).items.find(x => x.key === 'X').group, 'check');
check('메뉴가 1개면 나누지 않음', C.menuQuadrants([{ margin: 1000, monthly: 10 }]).ok, false);

/* 10. 직접 만든 재료 */
section('10. 직접 만든 재료 (소스·육수: 들어간 재료 ÷ 완성량)');
const mdList = [
  { id: 'ketchup', name: '케첩', price: 4000, packSize: 1, packUnit: 'kg', packCount: 1 },
  { id: 'worce', name: '우스터소스', price: 5000, packSize: 1, packUnit: 'L', packCount: 1 },
  { id: 'sugar', name: '설탕', price: 2000, packSize: 1, packUnit: 'kg', packCount: 1 },
  { id: 'sauce', name: '돈카츠 소스', made: true, packSize: 1, packUnit: 'kg', recipe: [
    { ingId: 'ketchup', qty: 500, unit: 'g' }, { ingId: 'worce', qty: 300, unit: 'mL' }, { ingId: 'sugar', qty: 200, unit: 'g' }] }
];
const mdMap = C.indexById(mdList);
const md = C.madeCost(mdList[3], mdMap);
check('케첩 500g 2,000 + 우스터 300mL 1,500 + 설탕 200g 400 = 3,900원', md.cost, 3900);
check('완성량 1kg → 1g당 3.9원', md.unitPrice, 3.9);
const resolved = C.indexById(C.resolveMade(mdList));
check('resolveMade: 소스의 값 = 3,900원', resolved.get('sauce').price, 3900);
check('원래 목록은 그대로(값 없음)', mdList[3].price, undefined);
const katsu = C.menuCost({ name: '로스카츠', price: 8000, items: [{ ingId: 'sauce', qty: 80, unit: 'g' }] }, resolved);
check('메뉴에 소스 80g → 312원', katsu.cost, 312);
const mdList2 = mdList.map(x => x.id === 'ketchup' ? { ...x, price: 6000 } : x);
check('케첩 값이 오르면 소스·메뉴 원가도 따라감 (80g → 392원)', C.menuCost({ price: 8000, items: [{ ingId: 'sauce', qty: 80, unit: 'g' }] }, C.indexById(C.resolveMade(mdList2))).cost, 392);
const nested = mdList.concat([{ id: 'dip', name: '찍먹 소스', made: true, packSize: 500, packUnit: 'g', recipe: [{ ingId: 'sauce', qty: 250, unit: 'g' }, { ingId: 'sugar', qty: 50, unit: 'g' }] }]);
check('직접 만든 재료 안에 직접 만든 재료: 975 + 100 = 1,075원', C.madeCost(nested[4], C.indexById(nested)).cost, 1075);
const loop = [
  { id: 'a', name: 'A', made: true, packSize: 1, packUnit: 'kg', recipe: [{ ingId: 'b', qty: 100, unit: 'g' }] },
  { id: 'b', name: 'B', made: true, packSize: 1, packUnit: 'kg', recipe: [{ ingId: 'a', qty: 100, unit: 'g' }] }
];
const lr = C.madeCost(loop[0], C.indexById(loop));
check('서로를 넣어 돌고 돌면 계산 안 함', [lr.ok, lr.cycle], [false, true]);
check('완성량이 없으면 계산 안 함', C.madeCost({ ...mdList[3], packSize: null }, mdMap).issues.includes('완성량을 적어 주세요'), true);
check('완성량 단위와 쓰는 단위 종류가 다르면 메뉴에서 계산 안 함', C.lineCost({ qty: 10, unit: 'mL' }, resolved.get('sauce')).ok, false);

/* 11. 옵션·세트 */
section('11. 옵션(곱빼기·토핑) · 세트 메뉴');
const opMap = C.indexById([{ id: 'n', price: 3000, packSize: 1, packUnit: 'kg', packCount: 1 }]);
const opBase = C.menuCost({ name: '우동', price: 8000, items: [{ ingId: 'n', qty: 1000, unit: 'g' }] }, opMap);
const big = C.optionCost(opBase, { name: '곱빼기', addPrice: 2000, items: [{ ingId: 'n', qty: 300, unit: 'g' }] }, opMap);
check('곱빼기: 10,000원 · 재료비 3,000 + 900 = 3,900원 · 39%', [big.price, big.cost, big.extraCost, big.rate], [10000, 3900, 900, 39]);
check('곱빼기 남는 금액 6,100원', big.margin, 6100);
const cheese = C.optionCost(opBase, { name: '치즈 추가', addPrice: 1500, costMode: 'quick', quickCost: 600 }, opMap);
check('치즈 추가(총액만): 9,500원 · 3,600원', [cheese.price, cheese.cost], [9500, 3600]);
check('추가 금액 0원(무료 곱빼기)도 계산', C.optionCost(opBase, { name: '무료 곱빼기', addPrice: 0, items: [{ ingId: 'n', qty: 300, unit: 'g' }] }, opMap).rate, 3900 / 8000 * 100);
check('추가 금액이 음수면 오류', C.optionCost(opBase, { addPrice: -100, items: [] }, opMap).complete, false);
const costBy = new Map([
  ['katsu', { name: '로스카츠', k: { price: 8000, cost: 4000, complete: true } }],
  ['udon', { name: '미니 우동', k: { price: 4000, cost: 1700, complete: true } }]
]);
const set1 = C.setCost({ price: 11000, items: [{ menuId: 'katsu', qty: 1 }, { menuId: 'udon', qty: 1 }] }, costBy);
check('세트: 따로 사면 12,000원 → 세트 11,000원 (1,000원 할인)', [set1.regular, set1.price, set1.discount], [12000, 11000, 1000]);
check('세트 재료비 5,700원 · 원가율 51.8%', [set1.cost, Math.round(set1.rate * 10) / 10], [5700, 51.8]);
check('세트 남는 금액 5,300원', set1.margin, 5300);
const set2 = C.setCost({ price: 20000, items: [{ menuId: 'katsu', qty: 2 }, { menuId: 'udon', qty: 1 }] }, costBy);
check('같은 메뉴 2개: 재료비 9,700원', set2.cost, 9700);
check('메뉴 1그릇뿐이면 세트 아님', C.setCost({ price: 7000, items: [{ menuId: 'katsu', qty: 1 }] }, costBy).complete, false);
check('없는 메뉴가 있으면 계산 덜 됨', C.setCost({ price: 7000, items: [{ menuId: 'katsu', qty: 1 }, { menuId: 'gone', qty: 1 }] }, costBy).complete, false);

/* 12. 가격 변동 */
section('12. 가격 변동 (기간 안 첫 가격 → 지금 가격)');
const logs = [
  { at: '2026-11-01T00:00:00Z', beforeUnit: 10, afterUnit: 11 },
  { at: '2026-11-20T00:00:00Z', beforeUnit: 11, afterUnit: 12 },
  { at: '2026-09-01T00:00:00Z', beforeUnit: 8, afterUnit: 10 }
];
const pc = C.priceChange(logs, 12, '2026-10-15T00:00:00Z');
check('기간 안 기록 2개: 10원 → 12원 = 20% 올라감', [pc.from, pc.to, pc.count, Math.round(pc.pct * 1e6) / 1e6], [10, 12, 2, 20]);
check('전체 기간: 8원 → 12원 = 50%', C.priceChange(logs, 12).pct, 50);
check('기간 안 기록이 없으면 null', C.priceChange(logs, 12, '2026-12-01T00:00:00Z'), null);

/* 13. 수수료·부가세 */
section('13. 수수료·부가세');
check('설정 없으면 빼는 돈 0', C.salesDeduct(10000, null), { vat: 0, fee: 0, total: 0, feeRate: 0 });
check('설정 없으면 꺼짐', C.feesActive({}), false);
check('부가세 포함: 11,000원 → 부가세 1,000원', C.salesDeduct(11000, { vatIncluded: true }).vat, 1000);
const fx = C.salesDeduct(10000, { cardRate: 1.5, deliveryShare: 40, deliveryRate: 12.5 });
check('평균 수수료율 = 60%×1.5 + 40%×12.5 = 5.9%', fx.feeRate, 5.9, 1e-9);
check('수수료 590원', fx.fee, 590, 1e-9);
check('배달 비율만 있고 배달 수수료 0이면 꺼짐', C.feesActive({ deliveryShare: 30 }), false);
check('범위 밖(150%·음수)은 0으로', C.normFees({ cardRate: 150, deliveryRate: -3 }), { cardRate: 0, deliveryShare: 0, deliveryRate: 0, vatIncluded: false });
const mp = C.monthlyProfit([{ complete: true, price: 10000, cost: 4000, deduct: 1000, monthly: 100 }], 300000);
check('한 달 예상 이익: (10,000 − 4,000 − 1,000) × 100 − 300,000 = 200,000', [mp.deduct, mp.gross, mp.profit], [100000, 500000, 200000]);
check('deduct 없으면 예전과 같음', C.monthlyProfit([{ complete: true, price: 10000, cost: 4000, monthly: 10 }], 0).profit, 60000);

/* 14. 입력 실수 확인 */
section('14. 입력 실수 확인 (단위 1000배·말이 안 되는 원가율)');
const loinG = { id: 'g1', name: '돼지 등심', price: 12000, packSize: 1, packUnit: 'g', packCount: 1 };
const odd1 = C.menuCost({ name: '로스카츠', price: 8000, items: [{ ingId: 'g1', qty: 150, unit: 'g' }] }, C.indexById([loinG]));
const s1 = C.sanityIssues(odd1);
check('1kg을 1g으로 고름 → 재료 하나가 판매가보다 비쌈', [s1.length, s1[0].kind, /판매가보다 비싸요/.test(s1[0].text)], [1, 'line', true]);
const ok1 = C.menuCost({ name: '로스카츠', price: 8000, items: [{ ingId: 'i1', qty: 150, unit: 'g' }] }, C.indexById([deungsim]));
check('맞게 적으면 문제 없음 (22.5%)', C.sanityIssues(ok1), []);
const bigUse = C.menuCost({ name: '로스카츠', price: 8000000, items: [{ ingId: 'i1', qty: 150, unit: 'kg' }] }, C.indexById([deungsim]));
check('한 그릇 150kg → 쓰는 양이 너무 많음', C.sanityIssues(bigUse)[0].kind, 'use');
const lowRate = C.menuCost({ name: '로스카츠', price: 8000, items: [{ ingId: 'i1', qty: 15, unit: 'g' }] }, C.indexById([deungsim]));
check('원가율 2.3% → 너무 낮음', C.sanityIssues(lowRate).map(x => x.kind), ['low']);
const highRate = C.menuCost({ name: '물', price: 1000, costMode: 'quick', quickCost: 2000 }, new Map());
check('원가율 200% → 확인', C.sanityIssues(highRate).map(x => x.kind), ['high']);
check('원가율 120%(손해)는 입력 실수로 보지 않음', C.sanityIssues(C.menuCost({ name: 'x', price: 1000, costMode: 'quick', quickCost: 1200 }, new Map())), []);
check('재료 단가: 1g에 12,000원 → kg 대신 g', C.ingSanity(loinG).kind, 'high');
check('재료 단가: 1000kg에 12,000원 → g 대신 kg', C.ingSanity({ price: 12000, packSize: 1000, packUnit: 'kg' }).kind, 'low');
check('재료 단가: 등심 1kg 12,000원은 정상', C.ingSanity(deungsim), null);
check('직접 만든 재료는 건너뜀', C.ingSanity({ made: true, price: 1, packSize: 1000, packUnit: 'kg' }), null);
check('개수: 1개 0.3원 → 확인', C.ingSanity({ price: 9, packSize: 30, packUnit: '개' }).kind, 'low');

/* 13. 네 번째 점검 회귀 테스트 (검토 문서의 숫자) */
section('13. 월 본전과 하루 목표를 따로 계산');
const be3 = C.breakEven(3730000, 8050 / 3, 30); // 한 그릇당 남는 금액 약 2,683.33원 (반올림 전 값으로 계산)
check('고정비 373만 원 ÷ 약 2,683.33원: 월 본전 1,391 · 하루 목표 47 · 47 × 30 = 1,410', [be3.monthly, be3.daily, be3.dailyTotal], [1391, 47, 1410]);

section('14. 주재료비가 비어 있으면 원가율·남는 금액을 정하지 않음');
const blank = C.menuCost({ name: '김밥', price: 5000, costMode: 'quick', quickCost: '' }, new Map());
check('총액만 적기 · 판매가만: 원가율·남는 금액 없음', [blank.ingEntered, blank.rate, blank.margin, blank.complete], [false, null, null, false]);
const blankCm = C.menuCost({ name: '김밥', price: 5000, costMode: 'quick', quickCost: '' }, new Map(), [{ label: '기본 반찬·물티슈', amount: 150 }]);
check('공통 비용 150원만 있어도 3%·4,850원으로 정하지 않음', [blankCm.common, blankCm.rate, blankCm.margin], [150, null, null]);
check('입력 중인 메뉴에는 ‘원가율이 너무 낮아요’ 없음', C.sanityIssues(blankCm), []);
const blankItems = C.menuCost({ name: '김밥', price: 5000, costMode: 'items', items: [] }, new Map(), [{ label: '기본 반찬·물티슈', amount: 150 }]);
check('재료별로 적기 · 재료 없음: 원가율·남는 금액 없음', [blankItems.ingEntered, blankItems.rate, blankItems.margin], [false, null, null]);
const filled = C.menuCost({ name: '김밥', price: 5000, costMode: 'quick', quickCost: 800 }, new Map(), [{ label: '기본 반찬·물티슈', amount: 150 }]);
check('주재료비 800 + 공통 비용 150 → 950원 · 19% · 4,050원', [filled.cost, filled.rate, filled.margin, filled.complete], [950, 19, 4050, true]);
check('실제로 낮은 원가율(2%)을 적으면 경고는 그대로', C.sanityIssues(C.menuCost({ name: 'x', price: 5000, costMode: 'quick', quickCost: 100 }, new Map())).map(x => x.kind), ['low']);
check('메뉴 재료비를 안 적었으면 옵션 원가율도 없음', C.optionCost(blank, { name: '곱빼기', addPrice: 1000, costMode: 'quick', quickCost: 300 }, new Map()).rate, null);

section('15. 남는 금액: 수수료 빼기 전·후');
const kim = C.menuCost({ name: '김밥', price: 5000, costMode: 'quick', quickCost: 950 }, new Map());
const ded = C.salesDeduct(5000, { cardRate: 2, deliveryShare: 0, deliveryRate: 0, vatIncluded: false });
check('재료비를 빼면 4,050원 · 카드 수수료 2%까지 빼면 3,950원', [kim.margin, kim.margin - ded.total], [4050, 3950]);
const pf100 = C.monthlyProfit([{ complete: true, price: 5000, cost: 950, deduct: ded.total, monthly: 100 }], 0);
check('월 100그릇이면 고정비 빼기 전 395,000원', pf100.gross, 395000);
const pfPart = C.monthlyProfit([{ complete: true, price: 5000, cost: 950, monthly: 100 }, { complete: true, price: 4000, cost: 1500, monthly: null }, { complete: true, price: 4000, cost: 1500, monthly: null }, { complete: false, monthly: null }], 0);
check('일부 메뉴만 판매량: 405,000원은 그대로 · 빠진 메뉴 따로', [pfPart.profit, pfPart.included.length, pfPart.noSales.length, pfPart.incomplete.length], [405000, 1, 2, 1]);

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
