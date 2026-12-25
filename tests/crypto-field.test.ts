import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cloneWriteDataForEncryption,
  collectWhereRelations,
  collectWhereSelect,
  DECRYPTION_ERROR_MARKER,
  decryptField,
  decryptResultDeep,
  encryptField,
  encryptWriteData,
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

test('encrypted where matcher preserves non-encrypted conditions in a mixed relation filter', () => {
  const where = {
    items: {
      some: {
        productId: { in: ['product-1', 'product-2'] },
        spec: { contains: '500ml', mode: 'insensitive' },
        quantity: { gte: 2, lte: 5 },
      },
    },
  };
  const matching = {
    id: 'order-1',
    items: [{ id: 'item-1', productId: 'product-2', spec: '500ML bottle', quantity: 3 }],
  };
  const wrongProduct = {
    id: 'order-2',
    items: [{ id: 'item-2', productId: 'product-3', spec: '500ML bottle', quantity: 3 }],
  };
  const wrongQuantity = {
    id: 'order-3',
    items: [{ id: 'item-3', productId: 'product-2', spec: '500ML bottle', quantity: 1 }],
  };

  assert.equal(hasEncryptedWhereFilter('SalesOrder', where), true);
  assert.equal(matchesDecryptedWhere('SalesOrder', matching, where), true);
  assert.equal(matchesDecryptedWhere('SalesOrder', wrongProduct, where), false);
  assert.equal(matchesDecryptedWhere('SalesOrder', wrongQuantity, where), false);
  assert.equal(
    matchesDecryptedWhere('SalesOrder', matching, { items: { some: { productId: { in: [] }, spec: { contains: '500ml' } } } }),
    false,
  );
});

test('encrypted where matcher supports scalar null, equals, membership, negation and range operators', () => {
  const row = { id: 'customer-2', name: 'Acme North', debtBalance: 18, category: null };
  assert.equal(matchesDecryptedWhere('Customer', row, { name: { equals: 'acme north', mode: 'insensitive' } }), true);
  assert.equal(matchesDecryptedWhere('Customer', row, { debtBalance: { in: [12, 18] } }), true);
  assert.equal(matchesDecryptedWhere('Customer', row, { debtBalance: { notIn: [18, 20] } }), false);
  assert.equal(matchesDecryptedWhere('Customer', row, { debtBalance: { not: { lt: 18 } } }), true);
  assert.equal(matchesDecryptedWhere('Customer', row, { debtBalance: { gt: 10, gte: 18, lt: 19, lte: 18 } }), true);
  assert.equal(matchesDecryptedWhere('Customer', row, { category: null }), true);
  assert.equal(matchesDecryptedWhere('Customer', row, { category: { not: null } }), false);
});

test('encrypted relation matcher supports every, none and to-one isNot', () => {
  const where = {
    items: {
      every: { spec: { contains: 'bottle', mode: 'insensitive' } },
      none: { skuCode: { equals: 'BLOCKED' } },
    },
    customer: { isNot: { name: { equals: 'Blocked Customer', mode: 'insensitive' } } },
  };
  const matching = {
    id: 'order-4',
    items: [
      { id: 'item-4a', spec: 'Glass Bottle', skuCode: 'OK-1' },
      { id: 'item-4b', spec: 'Steel bottle', skuCode: 'OK-2' },
    ],
    customer: { id: 'customer-4', name: 'Open Customer' },
  };
  const notEvery = {
    ...matching,
    items: [...matching.items, { id: 'item-4c', spec: 'Cup', skuCode: 'OK-3' }],
  };
  const failsNone = {
    ...matching,
    items: [...matching.items, { id: 'item-4d', spec: 'Bottle', skuCode: 'BLOCKED' }],
  };
  const failsIsNot = {
    ...matching,
    customer: { id: 'customer-5', name: 'Blocked Customer' },
  };

  assert.equal(matchesDecryptedWhere('SalesOrder', matching, where), true);
  assert.equal(matchesDecryptedWhere('SalesOrder', notEvery, where), false);
  assert.equal(matchesDecryptedWhere('SalesOrder', failsNone, where), false);
  assert.equal(matchesDecryptedWhere('SalesOrder', failsIsNot, where), false);
});

test('v2.2.73-fix5: cloneWriteDataForEncryption preserves caller payload across retries and keeps Date/Decimal instances intact', () => {
  const createdAt = new Date('2026-12-25T12:00:00Z');
  const decimalLike = { d: [100], e: 2, s: 1 };
  const original = {
    customerName: '测试客户',
    createdAt,
    amount: decimalLike,
    items: { create: [{ productName: '消毒柜', spec: '双门' }] },
  };
  const firstAttempt = cloneWriteDataForEncryption(original);
  encryptWriteData('SalesOrder', firstAttempt, { applyCreateDefaults: true });

  assert.equal(original.customerName, '测试客户', '调用方顶层字段不得被原地改写');
  assert.equal(original.items.create[0].productName, '消毒柜', '调用方嵌套字段不得被原地改写');
  assert.equal(firstAttempt.createdAt, createdAt, 'Date 实例保持原引用');
  assert.equal(firstAttempt.amount, decimalLike, 'Prisma Decimal 实例保持原引用');
  assert.notEqual(firstAttempt.items.create[0].productName, '消毒柜', '克隆后的嵌套加密字段已被加密');
  assert.equal(decryptResultDeep(firstAttempt.items.create[0].productName), '消毒柜');

  // 模拟事务重试复用同一 original：二次加密仍基于明文，不会双重加密
  const retryAttempt = cloneWriteDataForEncryption(original);
  encryptWriteData('SalesOrder', retryAttempt, { applyCreateDefaults: true });
  assert.equal(decryptResultDeep(retryAttempt.items.create[0].productName), '消毒柜');
});
