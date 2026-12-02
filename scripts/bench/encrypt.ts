// @ts-nocheck -- 压测/造数工具，不参与构建类型检查
import pg from 'pg';
import { encryptField } from '../../src/lib/crypto-field';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const plan: Record<string, string[]> = {
  products: ['name', 'pinyin', 'sku_code', 'spec', 'brand', 'category'],
  customers: ['name', 'pinyin', 'category'],
  sales_orders: ['customer_name', 'salesperson_name', 'creator_name', 'remark'],
  sales_order_items: ['product_name', 'spec', 'sku_code', 'barcode'],
};
(async () => {
  await c.connect();
  for (const [table, cols] of Object.entries(plan)) {
    let last = ''; let n = 0; const t = Date.now();
    for (;;) {
      const rows = (await c.query(`select id, ${cols.join(',')} from ${table} where id > $1 order by id limit 5000`, [last])).rows;
      if (!rows.length) break;
      last = rows[rows.length - 1].id;
      const params: unknown[] = []; const values: string[] = [];
      rows.forEach((r, i) => { const base = i * (cols.length + 1); params.push(r.id, ...cols.map((k) => encryptField(r[k]) ?? null)); values.push(`(${Array.from({ length: cols.length + 1 }, (_, j) => `$${base + j + 1}`).join(',')})`); });
      await c.query(`update ${table} t set ${cols.map((k) => `${k}=v.${k}`).join(',')} from (values ${values.join(',')}) as v(id,${cols.join(',')}) where t.id=v.id`, params);
      n += rows.length;
    }
    console.log(table, n, Date.now() - t, 'ms');
  }
  await c.end();
})();
