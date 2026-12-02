export interface ProductIdentityFields {
  name: unknown;
  spec: unknown;
  skuCode?: unknown;
  brand?: unknown;
}

export interface ProductIdentitySource {
  id?: string;
  name: string;
  spec: string | null;
  skuCode?: string | null;
  brand: string | null;
  hasMultiSpec?: boolean;
  specLabel?: string | null;
  variants?: Array<{ specName: string; skuCode?: string | null }>;
}

export function normalizeProductIdentityPart(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('zh-CN');
}

export function productIdentityKey(fields: ProductIdentityFields): string {
  return JSON.stringify([
    normalizeProductIdentityPart(fields.name),
    normalizeProductIdentityPart(fields.spec),
    normalizeProductIdentityPart(fields.skuCode),
    normalizeProductIdentityPart(fields.brand),
  ]);
}

export function multiSpecParentKey(name: unknown, brand: unknown, specLabel: unknown): string {
  return JSON.stringify([
    normalizeProductIdentityPart(name),
    normalizeProductIdentityPart(brand),
    normalizeProductIdentityPart(specLabel),
  ]);
}

export function productIdentityKeys(product: ProductIdentitySource): string[] {
  if (product.hasMultiSpec && product.variants?.length) {
    return product.variants.map((variant) =>
      productIdentityKey({
        name: product.name,
        spec: variant.specName,
        skuCode: variant.skuCode ?? product.skuCode,
        brand: product.brand,
      })
    );
  }
  return [
    productIdentityKey({
      name: product.name,
      spec: product.spec,
      skuCode: product.skuCode,
      brand: product.brand,
    }),
  ];
}

export function hasDuplicateProductIdentities(fields: ProductIdentityFields[]): boolean {
  const keys = fields.map(productIdentityKey);
  return new Set(keys).size !== keys.length;
}
