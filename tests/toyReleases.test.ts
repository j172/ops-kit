// 歷代商品（P-127／Q516–Q518）：型別函式、驗證規則、共用元件輸出、蝦皮比對、試點資料（大獸神、MMPR 第一季 Dino Megazord）。執行：npm run test:unit
process.env.USE_MOCK = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { legacy } from '../src/lib/legacy';
import { loadSeriesDetail } from '../src/lib/seriesSubpageData';
import {
  TOY_RELEASE_HOSTS,
  collectToyReleases,
  formatReleaseDate,
  matchReleaseProducts,
  releaseSourceName,
  sortToyReleases,
  type ToyRelease,
} from '../src/lib/toyReleases';
import { TOY_RELEASE_HOSTS as RULE_HOSTS, checkObjectReleases, checkToyReleases, isOfficialReleaseUrl, validReleaseDate } from '../scripts/lib/toyReleaseRules.js';
import { ToyReleases } from '../src/components/series/ToyReleases';
import { MechaSection } from '../src/components/series/MechaSection';
import type { Detail } from '../src/lib/seriesDetail';
import type { Product, Series } from '../src/lib/types';

const html = (el: unknown) => renderToStaticMarkup(el as never);

const bandai: ToyRelease = {
  id: 'bandai-dxrobo-universe-daizyujin',
  nameAsPrinted: 'DXROBO UNIVERSE DAIZYUJIN',
  maker: 'BANDAI',
  line: 'DXROBO UNIVERSE',
  releaseDate: '2025-03-29',
  region: 'JP',
  channel: 'general',
  sourceUrl: 'https://toy.bandai.co.jp/tc/item/01_5179/',
  sourceName: 'BANDAI TOYS 官方商品頁',
  matchNames: ['DXROBO UNIVERSE 大獸神'],
};
const actionToys: ToyRelease = {
  id: 'action-toys-mighty-deformed-daizyujin',
  nameAsPrinted: '大獸神',
  maker: 'Action Toys',
  line: 'MIGHTY DEFORMED',
  releaseDate: '2024-Q2',
  releaseStatus: 'planned',
  region: 'HK',
  sourceUrl: 'https://actiontoys.com.hk/zh-hant/products/23/',
};

// ── 純函式 ──
test('發售日顯示：完整日期、年月、季度、預定', () => {
  assert.equal(formatReleaseDate('2025-03-29'), '2025 年 3 月 29 日');
  assert.equal(formatReleaseDate('2020-03'), '2020 年 3 月');
  assert.equal(formatReleaseDate('2024-Q2', 'planned'), '預定 2024 年第二季');
  assert.equal(formatReleaseDate('2024-Q4'), '2024 年第四季');
});

test('排序：依發售日升冪（季度視為該季第一個月），同日依 id', () => {
  const list = sortToyReleases([bandai, actionToys, { ...bandai, id: 'a-early', releaseDate: '2024-03' }]);
  assert.deepEqual(list.map((r) => r.id), ['a-early', 'action-toys-mighty-deformed-daizyujin', 'bandai-dxrobo-universe-daizyujin']);
  assert.deepEqual(sortToyReleases(null), []);
});

test('來源名稱：資料裡的名稱優先，否則由網域推出', () => {
  assert.equal(releaseSourceName(bandai), 'BANDAI TOYS 官方商品頁');
  assert.equal(releaseSourceName(actionToys), 'Action Toys 官方網站');
  assert.equal(releaseSourceName({ sourceUrl: 'https://consumercare.hasbro.com/x' }), 'Hasbro 官方網站');
});

test('官方網域清單在 TypeScript 與驗證規則兩處一致', () => {
  assert.deepEqual([...TOY_RELEASE_HOSTS], [...RULE_HOSTS]);
});

// ── 驗證規則 ──
test('規則：官方授權廠商 https 官方頁才算；零售、拍賣、媒體、非 https 都不算', () => {
  assert.equal(isOfficialReleaseUrl('https://toy.bandai.co.jp/tc/item/01_5179/'), true);
  assert.equal(isOfficialReleaseUrl('https://consumercare.hasbro.com/en-us/product/x/ABC'), true);
  assert.equal(isOfficialReleaseUrl('https://actiontoys.com.hk/zh-hant/products/23/'), true);
  assert.equal(isOfficialReleaseUrl('http://toy.bandai.co.jp/tc/item/01_5179/'), false);
  assert.equal(isOfficialReleaseUrl('https://www.bigbadtoystore.com/Product/VariationDetails/261817'), false);
  assert.equal(isOfficialReleaseUrl('https://toy-people.com/?p=85526'), false);
  assert.equal(isOfficialReleaseUrl('https://www.mercari.com/jp/items/m123/'), false);
  assert.equal(isOfficialReleaseUrl('https://toy.bandai.co.jp/'), false, '根目錄不算商品頁');
});

test('規則：發售日格式', () => {
  for (const ok of ['2025', '2025-03', '2025-03-29', '2024-Q2']) assert.equal(validReleaseDate(ok), true, ok);
  for (const bad of ['2025-13', '2025-03-32', '2024-Q5', '2024Q2', '三月', '']) assert.equal(validReleaseDate(bad), false, bad);
});

const obj = (toyReleases: unknown) => ({ toyReleases });
test('規則：兩筆試點資料通過；缺欄位、價格、庫存、圖片、第三方來源、重複 id 都被擋', () => {
  assert.deepEqual(checkObjectReleases('x', 'mechaVehicles[0]', obj([bandai, actionToys])), []);
  const rules = (r: Record<string, unknown>) => checkObjectReleases('x', 'm', obj([{ ...bandai, ...r }])).map((v) => v.rule);
  assert.ok(rules({ priceYen: 5280 }).includes('R-tr-forbidden'));
  assert.ok(rules({ price: 100 }).includes('R-tr-forbidden'));
  assert.ok(rules({ stock: 3 }).includes('R-tr-forbidden'));
  assert.ok(rules({ image: '/images/x.webp' }).includes('R-tr-forbidden'));
  assert.ok(rules({ sourceUrl: 'https://www.mercari.com/jp/items/m1/' }).includes('R-tr-source'));
  assert.ok(rules({ sourceUrl: 'https://toy.bandai.co.jp/tc/item/01_5179/?utm_source=x' }).includes('R-tr-source'));
  assert.ok(rules({ releaseDate: '2025-13' }).includes('R-tr-date'));
  assert.ok(rules({ region: 'CN' }).includes('R-tr-region'));
  assert.ok(rules({ channel: 'mystery' }).includes('R-tr-channel'));
  assert.ok(rules({ nameAsPrinted: ' ' }).includes('R-tr-name'));
  assert.ok(rules({ id: 'Bad_ID' }).includes('R-tr-id'));
  assert.ok(rules({ sourceName: 'L3 轉載' }).includes('R-tr-public'));
  const dup = checkToyReleases({ slug: 'x', mechaVehicles: [obj([bandai]), obj([bandai])] });
  assert.ok(dup.some((v) => v.rule === 'R-tr-id'));
  assert.ok(checkObjectReleases('x', 'm', obj('not-an-array')).some((v) => v.rule === 'R-tr-shape'));
});

// ── 共用元件 ──
test('元件：商品名照印刷原樣、廠商、地區、發售日、官方來源連結；沒有價格、庫存、等級代號', () => {
  const out = html(createElement(ToyReleases, { releases: [actionToys, bandai], objectName: '大獸神' }));
  assert.ok(out.includes('歷代商品'));
  assert.ok(out.includes('DXROBO UNIVERSE DAIZYUJIN') && out.includes('>大獸神<'));
  assert.ok(out.includes('BANDAI（DXROBO UNIVERSE） / 日本 / 2025 年 3 月 29 日 / 一般販售'));
  assert.ok(out.includes('Action Toys（MIGHTY DEFORMED） / 香港 / 預定 2024 年第二季'));
  assert.ok(out.includes('href="https://toy.bandai.co.jp/tc/item/01_5179/?utm_source=mall.j172.tw"'), '外連經 withOutboundUtm');
  assert.ok(!/NT\$|日圓|定價|HK\$|庫存|現貨|有貨|價格|\bL[123]\b|replaceWhenOfficial/.test(out), '不得出現價格、庫存、等級');
  assert.ok(!out.includes('蝦皮'), '沒有對應商品時沒有購買鈕');
  assert.ok(out.indexOf('預定 2024') < out.indexOf('2025 年 3 月'), '依發售日排序');
  assert.equal(html(createElement(ToyReleases, { releases: [], objectName: 'x' })), '');
  assert.equal(html(createElement(ToyReleases, { releases: undefined, objectName: 'x' })), '');
});

const shopProduct = (over: Partial<Product> = {}) =>
  ({ id: 7, slug: 'p-1-2', display_name: 'DXROBO UNIVERSE 大獸神 恐龍戰隊', shopee_title: '', shopee_raw_url: 'https://s.shopee.tw/abc123', price: 0, ...over }) as unknown as Product;

test('蝦皮：站長商店有對應商品才顯示「前往蝦皮購買」，一律原始短連結、sponsored nofollow；沒有就沒有', () => {
  const p = shopProduct();
  const map = matchReleaseProducts([bandai, actionToys], [p]);
  assert.equal(map.get(bandai.id), p);
  assert.equal(map.has(actionToys.id), false, '別的商品不連');
  const out = html(createElement(ToyReleases, { releases: [bandai, actionToys], objectName: '大獸神', shop: map }));
  assert.equal((out.match(/前往蝦皮購買/g) ?? []).length, 2, '可見文字與 aria-label 各一次（同一顆按鈕）');
  assert.ok(out.includes('href="https://s.shopee.tw/abc123"'), '原始短連結，不加 UTM、不換成展開網址');
  assert.ok(/rel="sponsored nofollow noopener"/.test(out));
  assert.equal((out.match(/data-shopee-cta/g) ?? []).length, 1);
});

test('蝦皮比對：保守字串配對；沒有短連結的商品不算；太短的名稱不配', () => {
  assert.equal(matchReleaseProducts([bandai], [shopProduct({ shopee_raw_url: '' as never })]).size, 0);
  assert.equal(matchReleaseProducts([bandai], [shopProduct({ display_name: '萬代 DX 玩具 其他' })]).size, 0);
  assert.equal(matchReleaseProducts([{ ...bandai, nameAsPrinted: 'DX', matchNames: [] }], [shopProduct({ display_name: 'DX 大獸神' })]).size, 0);
  assert.equal(matchReleaseProducts([], [shopProduct()]).size, 0);
});

test('機體區段：把歷代商品掛在對應機體卡片底下（共用元件），其他機體沒有', () => {
  const series = { slug: 'demo', name: '測試作品', franchiseSlug: 'super-sentai', era: 'heisei', year: 1992 } as unknown as Series;
  const detail = {
    mechaVehicles: [
      { nameZh: '大獸神', nameJa: '大獣神', category: 'mecha', toyReleases: [bandai] },
      { nameZh: '剛龍神', nameJa: '剛龍神', category: 'mecha' },
    ],
  } as unknown as Detail;
  const out = html(createElement(MechaSection, { series, detail }));
  assert.equal((out.match(/class="toy-releases/g) ?? []).length, 1);
  assert.ok(out.includes('DXROBO UNIVERSE DAIZYUJIN'));
});

// ── 試點資料與頁面輸出 ──
async function load(fslug: string, slug: string) {
  const catalog = await legacy.catalog();
  const f = (catalog.TOKUSATSU_FRANCHISES as Record<string, { seriesList: Array<{ slug: string }> }>)[fslug];
  const s = f.seriesList.find((x) => x.slug === slug) as unknown as Series;
  const detail = (await loadSeriesDetail(fslug, slug, s as never)) as unknown as Detail;
  return { f, s, detail };
}

test('試點資料：大獸神＝萬代 DXROBO UNIVERSE（2025-03-29）與 Action Toys MIGHTY DEFORMED（預定 2024 第二季，香港）', async () => {
  const { detail } = await load('super-sentai', 'zyuranger');
  const m = detail.mechaVehicles?.find((x) => x.nameJa === '大獣神');
  const list = sortToyReleases(m?.toyReleases);
  assert.deepEqual(list.map((r) => [r.maker, r.releaseDate, r.region]), [
    ['Action Toys', '2024-Q2', 'HK'],
    ['BANDAI', '2025-03-29', 'JP'],
  ]);
  assert.equal(list[0].releaseStatus, 'planned');
  assert.ok(list.every((r) => isOfficialReleaseUrl(r.sourceUrl)));
  assert.deepEqual(checkToyReleases(detail as never), []);
});

test('試點資料：MMPR 第一季 Dino Megazord＝Hasbro 美版兩款（官方產品頁），只有這一台有', async () => {
  const { detail } = await load('power-rangers', 'mighty-morphin-s1');
  const withReleases = (detail.mechaVehicles ?? []).filter((m) => m.toyReleases?.length);
  assert.equal(withReleases.length, 1);
  assert.equal(withReleases[0].nameEn ?? withReleases[0].nameZh, 'Dino Megazord');
  const list = sortToyReleases(withReleases[0].toyReleases);
  assert.deepEqual(list.map((r) => [r.maker, r.releaseDate, r.region]), [
    ['Hasbro', '2020-03', 'US'],
    ['Hasbro', '2022-08', 'US'],
  ]);
  assert.ok(list.every((r) => isOfficialReleaseUrl(r.sourceUrl)));
  assert.deepEqual(checkToyReleases(detail as never), []);
});

test('第三方與未授權商品（例：招財貓 MC-03S）、價格、庫存不在任何作品的歷代商品裡', async () => {
  const catalog = await legacy.catalog();
  let n = 0;
  for (const [fslug, f] of Object.entries(catalog.TOKUSATSU_FRANCHISES as Record<string, { seriesList: Array<{ slug: string }> }>)) {
    for (const s of f.seriesList) {
      const d = (await loadSeriesDetail(fslug, s.slug, s as never)) as unknown as Detail | null;
      if (!d) continue;
      const all = collectToyReleases(d.mechaVehicles);
      n += all.length;
      assert.deepEqual(checkToyReleases(d as never), [], `${fslug}/${s.slug}`);
      assert.ok(!/MC-03S|招財貓/.test(JSON.stringify(all)));
    }
  }
  assert.equal(n, 4, '目前只有試點的 4 筆');
});

test('JSON-LD：歷代商品是第三方玩具，不輸出 Product 標記，也不洩漏到結構化資料', async () => {
  const sd: any = await legacy.structuredData();
  for (const [fslug, slug] of [['super-sentai', 'zyuranger'], ['power-rangers', 'mighty-morphin-s1']]) {
    const { f, s, detail } = await load(fslug, slug);
    const ld = JSON.stringify(sd.buildTokusatsuSeriesGraphJsonLd(f, s, [], {}, 'https://mall.j172.tw', detail, null, null));
    assert.ok(!/DXROBO|MIGHTY DEFORMED|Lightning Collection|Zord Ascension|actiontoys|consumercare\.hasbro/.test(ld), `${slug} JSON-LD 不含歷代商品`);
    assert.ok(!/"@type":"Product"/.test(ld), `${slug} 沒有商品就沒有 Product 標記`);
  }
});
