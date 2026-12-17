export interface ProductSearchCandidate {
  id: string;
  name?: string | null;
  spec?: string | null;
  pinyin?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
  updatedAt?: Date | string | null;
  variants?: Array<{
    specName?: string | null;
    skuCode?: string | null;
    barcode?: string | null;
  }>;
}

function matchScore(value: unknown, keyword: string, exact: number, prefix: number, contains: number): number {
  const text = String(value || '').trim().toLocaleLowerCase();
  if (!text) return Number.POSITIVE_INFINITY;
  if (text === keyword) return exact;
  if (text.startsWith(keyword)) return prefix;
  const position = text.indexOf(keyword);
  return position >= 0 ? contains + Math.min(position, 99) / 100 : Number.POSITIVE_INFINITY;
}

export function scoreProductRelevance(product: ProductSearchCandidate, input: string): number {
  const keyword = input.trim().toLocaleLowerCase();
  if (!keyword) return 0;
  const scores = [
    matchScore(product.barcode, keyword, 0, 2, 8),
    matchScore(product.skuCode, keyword, 0, 3, 9),
    matchScore(product.name, keyword, 1, 4, 5),
    matchScore(product.spec, keyword, 1.1, 4.1, 5.1),
    matchScore(product.pinyin, keyword, 6, 7, 10),
  ];
  for (const variant of product.variants || []) {
    scores.push(
      matchScore(variant.barcode, keyword, 0.1, 2.1, 8.1),
      matchScore(variant.skuCode, keyword, 0.1, 3.1, 9.1),
      matchScore(variant.specName, keyword, 1.1, 4.1, 5.1)
    );
  }
  return Math.min(...scores);
}

export function sortProductsByRelevance<T extends ProductSearchCandidate>(products: readonly T[], input: string): T[] {
  const keyword = input.trim();
  if (!keyword) {
    return [...products].sort((a, b) => {
      const dateDelta = new Date(String(b.updatedAt || 0)).getTime() - new Date(String(a.updatedAt || 0)).getTime();
      return (Number.isFinite(dateDelta) ? dateDelta : 0) || a.id.localeCompare(b.id);
    });
  }
  return products
    .map((product, index) => ({ product, index, score: scoreProductRelevance(product, keyword) }))
    .sort((a, b) => {
      // v2.2.16：避免双方均为 Infinity 时相减得到 NaN 而跳过 updatedAt/id 稳定排序
      if (a.score !== b.score) return a.score < b.score ? -1 : 1;
      const dateDelta = new Date(String(b.product.updatedAt || 0)).getTime() - new Date(String(a.product.updatedAt || 0)).getTime();
      if (Number.isFinite(dateDelta) && dateDelta !== 0) return dateDelta;
      return a.product.id.localeCompare(b.product.id) || a.index - b.index;
    })
    .map(({ product }) => product);
}
