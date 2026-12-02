const PRINTER_PROFILE_KEYS = Object.freeze(['A4', 'NEEDLE', 'RECEIPT', 'LABEL']);

function emptyPrinterMappings() {
  return { A4: '', NEEDLE: '', RECEIPT: '', LABEL: '' };
}

function normalizePrinterMappings(input) {
  const normalized = emptyPrinterMappings();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return normalized;

  for (const key of PRINTER_PROFILE_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.length <= 256) normalized[key] = value.trim();
  }
  return normalized;
}

function validatePrinterMappings(input, availablePrinterNames) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('打印机分配配置无效');
  }
  for (const key of Object.keys(input)) {
    if (!PRINTER_PROFILE_KEYS.includes(key)) throw new Error('打印机类型无效');
  }

  const availableNames = new Set(availablePrinterNames);
  const normalized = emptyPrinterMappings();
  for (const key of PRINTER_PROFILE_KEYS) {
    const value = input[key] ?? '';
    if (typeof value !== 'string' || value.length > 256) throw new Error('打印机名称无效');
    const name = value.trim();
    if (name && !availableNames.has(name)) throw new Error('所选打印机不在当前系统打印机列表中，请刷新后重试');
    normalized[key] = name;
  }
  return normalized;
}

module.exports = { PRINTER_PROFILE_KEYS, emptyPrinterMappings, normalizePrinterMappings, validatePrinterMappings };
