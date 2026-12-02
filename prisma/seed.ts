import 'dotenv/config';

// Deliberate/manual seed only. Never run automatically during deployment.
if (process.env.MANUAL_SEED !== '1') {
  console.error('Seed refused: set MANUAL_SEED=1 and explicitly review this script before running.');
  process.exit(1);
}
if (!process.env.SEED_ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD.length < 12) {
  console.error('Manual seed requires SEED_ADMIN_PASSWORD (at least 12 characters); no password is logged.');
  process.exit(1);
}
import { createHalfPaperSalesLayout, createA4SalesLayout } from '../src/lib/print-template';
import { UserRole, AccountType, OrderType, OrderStatus, PaymentStatus, InventoryBizType, FundFlowType, FundDirection } from '../src/generated/prisma/client';
import bcrypt from 'bcryptjs';

import { getPrismaForSchema } from '../src/lib/prisma';
import { assertSeedEncryptionKeyCompatible } from '../src/lib/seed-encryption-check';
const prisma = getPrismaForSchema('public');

async function main() {
  // Seed 只能验证应用启动阶段建立的 public-schema 密钥绑定，不得自行建立或替换期望密钥。
  const binding = await assertSeedEncryptionKeyCompatible(prisma);
  console.info(`[ERP][SEED] 已核验应用密钥绑定版本 ${binding.fingerprintVersion}；未执行任何业务写入前已完成检查。`);

  console.log('>>> 开始初始化进销存数据库种子数据...');

  // 1. 系统默认设置
  await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: {},
    create: {
      id: 1,
      shopName: '宏达五金建材批发商行',
      shopAddress: '广州市白云区五金批发市场A区18号',
      shopPhone: '13800138000',
      defaultUnit: '件',
      barcodePrefix: '690',
      allowNegativeStock: false,
      mergeSameProductOnScan: true,
      defaultFullPayment: false,
      showProfitOnSalesOrder: false,
      salesPriceHintFields: ['wholesalePrice', 'retailPrice', 'lastSalePrice', 'historyRange', 'purchasePrice'],
      enableMultiSpecBatch: true,
      autoCreateProduct: true,
      priceIncludesTax: true,
      priceDecimals: 2,
      qtyDecimals: 2,
    },
  });

  // 2. 人工明确指定密码的管理员账号；绝不写出密码。
  const adminPassword = process.env.SEED_ADMIN_PASSWORD as string;
  const adminHash = await bcrypt.hash(adminPassword, 12);

  const admin = await prisma.user.upsert({
    where: { username: 'admin' },
    update: {},
    create: {
      username: 'admin',
      passwordHash: adminHash,
      name: '张老板',
      role: UserRole.ADMIN,
      isActive: true,
    },
  });



  // 3. 默认资金账户
  const accountsData = [
    { name: '现金账户', type: AccountType.CASH, balance: 15000, isDefault: true },
    { name: '微信收款', type: AccountType.WECHAT, balance: 28600, isDefault: false },
    { name: '支付宝收款', type: AccountType.ALIPAY, balance: 12400, isDefault: false },
    { name: '对公银行卡', type: AccountType.BANK, balance: 85000, isDefault: false },
  ];

  const accounts: Record<string, string> = {};
  for (const acc of accountsData) {
    const created = await prisma.fundAccount.upsert({
      where: { name: acc.name },
      update: {},
      create: acc,
    });
    accounts[acc.name] = created.id;
  }

  // 4. 默认客户（包含“零售客户”及测试批发客户）
  const existingWalkIn = await prisma.customer.findFirst({ where: { isDefaultWalkIn: true } });
  const walkIn = existingWalkIn ?? await prisma.customer.create({
    data: {
      name: '零售客户',
      pinyin: 'lskh',
      isDefaultWalkIn: true,
      debtBalance: 0,
      remark: '系统默认零售客户',
    },
  });

  const existingC1 = await prisma.customer.findFirst({ where: { name: '顺发建材贸易行' } });
  const c1 = existingC1 ?? await prisma.customer.create({
    data: {
      name: '顺发建材贸易行',
      pinyin: 'sfjcmyh',
      phone: '13922223333',
      contact: '陈经理',
      address: '佛山市南海区大沥建材城B栋102',
      creditLimit: 50000,
      debtBalance: 2480,
      remark: '月结老客户，走批发价',
    },
  });

  const existingC2 = await prisma.customer.findFirst({ where: { name: '永兴装饰工程部' } });
  const c2 = existingC2 ?? await prisma.customer.create({
    data: {
      name: '永兴装饰工程部',
      pinyin: 'yxzsgcb',
      phone: '13766668888',
      contact: '王工',
      address: '东莞市厚街镇家具大道66号',
      creditLimit: 30000,
      debtBalance: 1350,
      remark: '工程赊销挂账客户',
    },
  });

  // 5. 测试供应商
  const existingSup = await prisma.supplier.findFirst({ where: { name: '正泰电气一级总代' } });
  if (!existingSup) {
    await prisma.supplier.create({
      data: {
        name: '正泰电气一级总代',
        pinyin: 'ztdqyjzd',
        phone: '13611112222',
        contact: '赵总',
        address: '温州市乐清市柳市工业区',
        payableBalance: 4500,
        remark: '主供空开、插座与电线',
      },
    });
  }

  // 6. 测试商品
  const productsSeed = [
    {
      name: '正泰 2P 32A 空气开关',
      pinyin: 'zt2p32akqkg',
      barcode: '6901001000011',
      skuCode: 'ZT-DZ47-2P32',
      brand: '正泰',
      taxCode: '109040101',
      primaryUnit: '个',
      multiUnits: [{ unit: '盒', rate: 10, wholesalePrice: 270, retailPrice: 340 }],
      spec: '2P / 32A',
      purchasePrice: 18.5,
      costPrice: 18.5,
      retailPrice: 35.0,
      wholesalePrice: 28.0,
      customPrice: 26.5,
      initialStock: 200,
      initialCost: 18.5,
      stockQty: 150,
      minStock: 30,
    },
    {
      name: '公牛 5位分控插线板 3米',
      pinyin: 'gn5wfkcxb3m',
      barcode: '6901001000028',
      skuCode: 'GN-B3050-3M',
      brand: '公牛',
      taxCode: '109040102',
      primaryUnit: '把',
      multiUnits: [{ unit: '箱', rate: 20, wholesalePrice: 740, retailPrice: 920 }],
      spec: '5位 / 3米',
      purchasePrice: 29.0,
      costPrice: 29.0,
      retailPrice: 48.0,
      wholesalePrice: 38.0,
      customPrice: 36.0,
      initialStock: 120,
      initialCost: 29.0,
      stockQty: 95,
      minStock: 20,
    },
    {
      name: '国标 BV2.5平方纯铜电线 100米/卷',
      pinyin: 'gbbv25pfctdx100mj',
      barcode: '6901001000035',
      skuCode: 'DX-BV25-RED',
      brand: '金龙羽',
      taxCode: '109040201',
      primaryUnit: '卷',
      spec: '红色 / 2.5平方 / 100米',
      purchasePrice: 165.0,
      costPrice: 165.0,
      retailPrice: 235.0,
      wholesalePrice: 198.0,
      customPrice: 192.0,
      initialStock: 80,
      initialCost: 165.0,
      stockQty: 68,
      minStock: 15,
    },
    {
      name: '304不锈钢角阀 加厚冷热通用',
      pinyin: '304bxgjfjhlrty',
      barcode: '6901001000042',
      skuCode: 'JF-304-STD',
      brand: '九牧',
      taxCode: '108030101',
      primaryUnit: '只',
      multiUnits: [{ unit: '盒', rate: 12, wholesalePrice: 150, retailPrice: 210 }],
      spec: '4分标准接口',
      purchasePrice: 8.2,
      costPrice: 8.2,
      retailPrice: 18.0,
      wholesalePrice: 13.0,
      customPrice: 12.0,
      initialStock: 300,
      initialCost: 8.2,
      stockQty: 8, // 故意设置低于预警值用于展示低库存预警
      minStock: 20,
    },
  ];

  const createdProducts = [];
  for (const p of productsSeed) {
    const prod = await prisma.product.upsert({
      where: { barcode: p.barcode },
      update: {},
      create: p,
    });
    createdProducts.push(prod);
  }

  // 7. 测试客户历史报价
  if (createdProducts.length >= 3) {
    await prisma.customerPrice.upsert({
      where: { customerId_productId_variantKey: { customerId: c1.id, productId: createdProducts[0].id, variantKey: '' } },
      update: {},
      create: {
        customerId: c1.id,
        productId: createdProducts[0].id,
        customPrice: 27.0,
        lastSalePrice: 27.0,
        minSalePrice: 26.0,
        maxSalePrice: 29.0,
      },
    });
    await prisma.customerPrice.upsert({
      where: { customerId_productId_variantKey: { customerId: c1.id, productId: createdProducts[2].id, variantKey: '' } },
      update: {},
      create: {
        customerId: c1.id,
        productId: createdProducts[2].id,
        customPrice: 195.0,
        lastSalePrice: 195.0,
        minSalePrice: 192.0,
        maxSalePrice: 200.0,
      },
    });
  }

  // 8. 测试销售单（仅在空表时创建）
  const existingOrders = await prisma.salesOrder.count();
  if (existingOrders === 0 && createdProducts.length >= 3) {
    const today = new Date();
    const dateStr = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const orderNo1 = `XSD${dateStr}0001`;
    const orderNo2 = `XSD${dateStr}0002`;

    await prisma.docSequence.upsert({
      where: { prefix_dateStr: { prefix: 'XSD', dateStr } },
      update: { lastSeq: 2 },
      create: { prefix: 'XSD', dateStr, lastSeq: 2 },
    });

    // 单据 1：赊销部分收款
    const order1 = await prisma.salesOrder.create({
      data: {
        orderNo: orderNo1,
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: today,
        customerId: c1.id,
        customerName: c1.name,
        salespersonId: admin.id,
        salespersonName: admin.name,
        creatorId: admin.id,
        creatorName: admin.name,
        totalQty: 60,
        goodsAmount: 3300,
        discountPercent: 100,
        discountedAmount: 3300,
        freightAmount: 180,
        receivableAmount: 3480,
        receivedAmount: 1000,
        unpaidAmount: 2480,
        costAmount: 2575,
        grossProfit: 905,
        paymentStatus: PaymentStatus.PARTIAL,
        accountId: accounts['微信收款'],
        deliveryCompany: '安能物流',
        trackingNo: 'AN202611220088',
        remark: '余款月底结清，已安排装车',
        items: {
          create: [
            {
              lineNo: 1,
              productId: createdProducts[0].id,
              productName: createdProducts[0].name,
              spec: createdProducts[0].spec,
              skuCode: createdProducts[0].skuCode,
              barcode: createdProducts[0].barcode,
              unit: '个',
              qty: 50,
              unitPrice: 27,
              amount: 1350,
              unitCost: 18.5,
              costAmount: 925,
              grossProfit: 425,
            },
            {
              lineNo: 2,
              productId: createdProducts[2].id,
              productName: createdProducts[2].name,
              spec: createdProducts[2].spec,
              skuCode: createdProducts[2].skuCode,
              barcode: createdProducts[2].barcode,
              unit: '卷',
              qty: 10,
              unitPrice: 195,
              amount: 1950,
              unitCost: 165,
              costAmount: 1650,
              grossProfit: 300,
            },
          ],
        },
      },
    });

    // 单据 2：全额赊销挂账（实收 0）
    await prisma.salesOrder.create({
      data: {
        orderNo: orderNo2,
        orderType: OrderType.SALE,
        status: OrderStatus.COMPLETED,
        orderDate: today,
        customerId: c2.id,
        customerName: c2.name,
        salespersonId: admin.id,
        salespersonName: admin.name,
        creatorId: admin.id,
        creatorName: admin.name,
        totalQty: 25,
        goodsAmount: 950,
        discountPercent: 100,
        discountedAmount: 950,
        freightAmount: 0,
        receivableAmount: 1350,
        receivedAmount: 0,
        unpaidAmount: 1350,
        costAmount: 725,
        grossProfit: 625,
        paymentStatus: PaymentStatus.UNPAID,
        remark: '工地急用，先货后款',
        items: {
          create: [
            {
              lineNo: 1,
              productId: createdProducts[1].id,
              productName: createdProducts[1].name,
              spec: createdProducts[1].spec,
              skuCode: createdProducts[1].skuCode,
              barcode: createdProducts[1].barcode,
              unit: '把',
              qty: 25,
              unitPrice: 54,
              amount: 1350,
              unitCost: 29,
              costAmount: 725,
              grossProfit: 625,
            },
          ],
        },
      },
    });

    await prisma.fundFlow.create({
      data: {
        flowNo: `SKD${dateStr}0001`,
        flowType: FundFlowType.SALE_RECEIPT,
        direction: FundDirection.IN,
        accountId: accounts['微信收款'],
        amount: 1000,
        customerId: c1.id,
        salesOrderId: order1.id,
        bizDate: today,
        operatorId: admin.id,
        operatorName: admin.name,
        remark: `销售单 ${orderNo1} 随单收款`,
      },
    });

    await prisma.inventoryLog.create({
      data: {
        productId: createdProducts[0].id,
        changeQty: -50,
        beforeQty: 200,
        afterQty: 150,
        unitCost: 18.5,
        bizType: InventoryBizType.SALE,
        bizId: order1.id,
        bizNo: orderNo1,
        operatorId: admin.id,
        operatorName: admin.name,
        remark: '初始化测试销售出库',
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: admin.id,
        username: admin.username,
        action: 'SYSTEM_SEED',
        entityType: 'System',
        ipAddress: '127.0.0.1',
        summary: `初始化系统完成：默认老板账号 admin，零售客户(${walkIn.id})及测试数据已就绪`,
      },
    });
  }


  // 9. 内置打印模板：销售单「二等分 (241x140mm, 默认)」与「A4 标准」
  const tplCount = await prisma.printTemplate.count();
  if (tplCount === 0) {
    await prisma.printTemplate.createMany({
      data: [
        {
          name: '二等分（默认）',
          docType: 'SALES_ORDER',
          isDefault: true,
          paperType: 'HALF',
          widthMm: 241,
          heightMm: 140,
          marginTop: 5,
          marginBottom: 6,
          marginLeft: 5,
          marginRight: 5,
          repeatHeader: true,
          repeatFooter: true,
          footerHeightMm: 8,
          layoutJson: createHalfPaperSalesLayout() as unknown as object,
        },
        {
          name: 'A4 标准送货单',
          docType: 'SALES_ORDER',
          isDefault: false,
          paperType: 'A4',
          widthMm: 210,
          heightMm: 297,
          marginTop: 10,
          marginBottom: 10,
          marginLeft: 10,
          marginRight: 10,
          repeatHeader: true,
          repeatFooter: true,
          footerHeightMm: 10,
          layoutJson: createA4SalesLayout() as unknown as object,
        },
      ],
    });
  }


  console.log('>>> 种子数据初始化完成！');
  console.log('    人工种子运行完成；账号密码未输出。');
}

main()
  .catch((e) => {
    console.error('Seed Error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
