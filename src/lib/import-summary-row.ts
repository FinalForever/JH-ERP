/**
 * v2.1.25（I5）：客户导出表末尾带一行「合计」（仅填期初欠款合计）。把导出表原样回灌到客户导入时，
 * 这一行曾被当成名为「合计」的新客户、并把全部欠款合计记成它的期初欠款，导致欠款总额翻倍。
 * 只有「名称恰为合计、其余文字列全部为空」的行才视为汇总行；真实客户哪怕叫“合计”，只要填了任一联系信息就照常导入。
 */
export function isExportSummaryRow(name: string, otherTextValues: Array<string | null | undefined>): boolean {
  if (String(name || '').replace(/\s+/g, '') !== '合计') return false;
  return otherTextValues.every((v) => !String(v ?? '').trim());
}
