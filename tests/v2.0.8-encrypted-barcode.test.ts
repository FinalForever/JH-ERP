import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decryptField, encryptField, isEncryptedField } from '../src/lib/crypto-field';
import { assertBarcodeValuesReadable, assertBarcodesAvailable, BarcodeDataIntegrityError, BarcodeTakenError } from '../src/lib/barcode-guard';
import { normalizeBarcode } from '../src/lib/barcode-normalize';

const salesImport = readFileSync(join(process.cwd(), 'src/app/api/sales/import/route.ts'), 'utf8');
const productImport = readFileSync(join(process.cwd(), 'src/app/api/products/import/route.ts'), 'utf8');
const quickPrice = readFileSync(join(process.cwd(), 'src/app/api/products/quick-price/route.ts'), 'utf8');
const productSearch = readFileSync(join(process.cwd(), 'src/lib/search-cache.ts'), 'utf8');

test('v2.0.8-encrypted-barcode: ProductVariant 与 SalesOrderItem 条码均为加密字段', () => {
  assert.equal(isEncryptedField('ProductVariant', 'barcode'), true);
  assert.equal(isEncryptedField('SalesOrderItem', 'barcode'), true);
  const raw = ' 06901234567890 ';
  const ciphertext = encryptField(raw)!;
  assert.notEqual(ciphertext, raw);
  assert.equal(decryptField(ciphertext), raw);
});

test('v2.0.8-encrypted-barcode: 销售导入不将密文条码用于数据库 where，解密投影后内存映射匹配', () => {
  assert.doesNotMatch(salesImport, /barcode:\s*\{\s*in:/);
  // v2.1.91（第 88 项）：查询前多了 `where: { isActive: true }`，仍然必须是解密投影后内存匹配
  assert.match(salesImport, /const barcodeProducts = await tx\.product\.findMany\(\{\s*where: \{ isActive: true \},\s*select:/);
  assert.match(salesImport, /registerExistingProduct\(product, productByIdentity, productByBarcode, productLoose\)/);
  const barcodeMap = new Map([[normalizeBarcode(decryptField(encryptField('6901234567890')!)!)!, 'product-1']]);
  assert.equal(barcodeMap.get(normalizeBarcode('6901234567890')!), 'product-1');
});

test('v2.0.8-encrypted-barcode: 产品导入与查价只通过解密投影/内存索引匹配条码', () => {
  assert.doesNotMatch(productImport, /where:\s*\{[^}]*barcode:\s*\{/s);
  assert.match(productImport, /const existingList = await prisma\.product\.findMany\(\{\s*select:/);
  assert.match(quickPrice, /searchProducts\(/);
  assert.match(productSearch, /已解密的轻量检索字段/);
  assert.match(productSearch, /const rows = await db\.product\.findMany\(\{ select: productSelect \}\)/);
  assert.match(productSearch, /barcode/);
});

function barcodeGuardTx(variantRows: Array<{ product_id: string; barcode: string }>) {
  let rawQueryCount = 0;
  return {
    $queryRaw: async () => {
      rawQueryCount += 1;
      return rawQueryCount === 1 ? [] : variantRows;
    },
    product: {
      findUnique: async () => ({ name: '已存在商品' }),
    },
  } as any;
}

test('barcode guard treats a valid encrypted specification barcode as a hit', async () => {
  const tx = barcodeGuardTx([{ product_id: 'product-1', barcode: encryptField('6901234567890')! }]);
  await assert.rejects(
    () => assertBarcodesAvailable(tx, ['6901234567890']),
    (error: unknown) => error instanceof BarcodeTakenError && error.code === '6901234567890',
  );
});

test('barcode guard rejects persisted plaintext because uniqueness cannot be verified safely', async () => {
  const tx = barcodeGuardTx([{ product_id: 'product-legacy', barcode: '6901234567890' }]);
  await assert.rejects(() => assertBarcodesAvailable(tx, ['6901234567890']), BarcodeDataIntegrityError);
});

test('barcode guard rejects damaged encrypted values instead of allowing a possible duplicate', async () => {
  const tx = barcodeGuardTx([{ product_id: 'product-damaged', barcode: 'enc:v1:damaged-single-field' }]);
  await assert.rejects(() => assertBarcodesAvailable(tx, ['6901234567890']), BarcodeDataIntegrityError);
});

test('barcode import rejects decrypted integrity markers instead of treating them as empty barcodes', () => {
  assert.throws(() => assertBarcodeValuesReadable(['[JH-ERP 加密数据异常：密钥不匹配或密文损坏，无法解密]']), BarcodeDataIntegrityError);
  assert.match(productImport, /assertProductBarcodeValuesReadable\(p\)/);
  assert.match(productImport, /assertProductBarcodeValuesReadable\(product\)/);
  assert.match(productImport, /err instanceof BarcodeDataIntegrityError/);
});
