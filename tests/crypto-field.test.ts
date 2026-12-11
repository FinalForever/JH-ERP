import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectWhereRelations,
  collectWhereSelect,
  DECRYPTION_ERROR_MARKER,
  decryptField,
  decryptResultDeep,
  encryptField,
  hasEncryptedWhereFilter,
  isDecryptionErrorValue,
  matchesDecryptedWhere,
  stripEncryptedWhere,
} from '../src/lib/crypto-field';

test('encrypted relation filters: collect nested OR fields and include the relation for matching', () => {
  const where = {
    status: { not: 'VOIDED' },
    OR: [
      { orderNo: { contains: 'SO-PERF' } },
      {
        items: {
          some: {
            OR: [
              { productName: { contains: '压测商品', mode: 'insensitive' } },
              { skuCode: { contains: 'SKU-7', mode: 'insensitive' } },
            ],
          },
        },
      },
    ],
  };

  assert.equal(hasEncryptedWhereFilter('SalesOrder', where), true);
  assert.deepEqual([...collectWhereRelations('SalesOrder', where)], ['items']);
  assert.deepEqual(stripEncryptedWhere('SalesOrder', where), { status: { not: 'VOIDED' } });
  assert.deepEqual(collectWhereSelect('SalesOrder', where), {
    id: true,
    status: true,
    orderNo: true,
    items: {
      select: {
        id: true,
        productName: true,
        skuCode: true,
      },
    },
  });
});

test('encrypted relation filters: unwrap direct some conditions before SQL filtering', () => {
  const where = {
    items: {
      some: {
        productName: { contains: '商品甲', mode: 'insensitive' },
      },
    },
  };

  assert.equal(hasEncryptedWhereFilter('SalesOrder', where), true);
  assert.deepEqual(stripEncryptedWhere('SalesOrder', where), {});
  assert.deepEqual([...collectWhereRelations('SalesOrder', where)], ['items']);
});

test('encrypted relation filters: projection supports nested encrypted fields through multiple relations', () => {
  const where = {
    items: {
      some: {
        product: {
          pinyin: { contains: 'yp', mode: 'insensitive' },
        },
      },
    },
  };

  assert.equal(hasEncryptedWhereFilter('SalesOrder', where), true);
  assert.deepEqual(collectWhereSelect('SalesOrder', where), {
    id: true,
    items: {
      select: {
        id: true,
        product: {
          select: {
            id: true,
            pinyin: true,
          },
        },
      },
    },
  });
});

test('encrypted relation matcher: finds a matching order line after decrypting fields', () => {
  const where = {
    items: {
      some: {
        OR: [
          { productName: { contains: '压测商品', mode: 'insensitive' } },
          { skuCode: { contains: 'SKU-7', mode: 'insensitive' } },
        ],
      },
    },
  };
  const row = {
    id: 'so-1',
    items: [{ id: 'line-1', productName: '压测商品-000001', skuCode: 'SKU-7001' }],
  };

  assert.equal(matchesDecryptedWhere('SalesOrder', row, where), true);
});

test('damaged encrypted values are field-scoped, visible, do not leak ciphertext, and cannot be written back', () => {
  const validCiphertext = encryptField('正常字段值') as string;
  const damagedCiphertext = 'enc:v1:damaged-single-field';
  const row = {
    name: validCiphertext,
    phone: damagedCiphertext,
    nested: { email: 'enc:v1:another-damaged-field' },
  };

  const result = decryptResultDeep(row);
  assert.equal(result.name, '正常字段值');
  assert.equal(result.phone, DECRYPTION_ERROR_MARKER);
  assert.equal(result.nested.email, DECRYPTION_ERROR_MARKER);
  assert.equal(JSON.stringify(result).includes(damagedCiphertext), false);
  assert.equal(isDecryptionErrorValue(result.phone), true);
  assert.throws(() => decryptField(damagedCiphertext), /密文格式损坏/);
  assert.throws(() => encryptField(result.phone), /拒绝写入解密错误标记/);
});

test('strict field decryption rejects persisted plaintext', () => {
  assert.throws(() => decryptField('旧版明文条码'), /检测到未加密的明文敏感字段/);
});

test('encrypted where matching does not treat a damaged field marker as a valid business match', () => {
  const row = { id: 'customer-1', name: DECRYPTION_ERROR_MARKER };
  assert.equal(
    matchesDecryptedWhere('Customer', row, { name: { contains: '客户甲', mode: 'insensitive' } }),
    false,
  );
});
