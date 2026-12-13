import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  getImageUploadReferenceCandidates,
  isValidAttachmentUploadReference,
  isValidImageUploadReference,
  normalizeUploadReference,
} from '../src/lib/upload-reference.mjs';
import { currentPrintTemplateLayoutError } from '../src/lib/print-template-layout.mjs';

const base = '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png';
const element = (imageUrl) => ({ id: 'logo', type: 'image', x: 0, y: 0, w: 10, h: 10, imageUrl });

test('上传 URL 只接受规范本站图片路径及白名单图片尺寸变体', () => {
  assert.equal(isValidImageUploadReference(base), true);
  assert.equal(isValidImageUploadReference(`${base}?w=160`), true);
  assert.equal(normalizeUploadReference(`${base}?w=160`, 'image'), base);
  assert.deepEqual(getImageUploadReferenceCandidates(`${base}?w=160`).slice(0, 2), [base, `${base}?w=48`]);
  for (const invalid of [
    'https://example.com/a.png', '//example.com/a.png', 'http://example.com/a.png',
    'javascript:alert(1)', '/api/uploads/not-a-uuid.png', `${base}?w=161`, `${base}?w=048`,
    `${base}?x=1`, '/api/uploads/123e4567-e89b-12d3-a456-426614174000.PnG',
    '/api/uploads/123e4567-e89b-12d3-a456-426614174000.pdf',
  ]) assert.equal(isValidImageUploadReference(invalid), false, invalid);
});

test('附件接受本站图片和 PDF，但 PDF 与任意变体参数都不作图片 URL', () => {
  const pdf = '/api/uploads/123e4567-e89b-12d3-a456-426614174000.pdf';
  assert.equal(isValidAttachmentUploadReference(base), true);
  assert.equal(isValidAttachmentUploadReference(pdf), true);
  assert.equal(isValidAttachmentUploadReference(`${pdf}?w=160`), false);
  assert.equal(isValidAttachmentUploadReference('https://example.com/file.pdf'), false);
});

test('打印模板布局只允许上传图片或固定店铺印章占位符', () => {
  const layout = (imageUrl) => ({ elements: [element(imageUrl)] });
  assert.equal(currentPrintTemplateLayoutError(layout(base)), null);
  assert.equal(currentPrintTemplateLayoutError(layout(`${base}?w=320`)), null);
  assert.equal(currentPrintTemplateLayoutError(layout('{{shop_stamp}}')), null);
  assert.equal(currentPrintTemplateLayoutError(layout('{{shop_logo}}')), null);
  assert.match(currentPrintTemplateLayoutError(layout('https://example.com/logo.png')), /本站上传/);
  assert.match(currentPrintTemplateLayoutError(layout('/api/uploads/123e4567-e89b-12d3-a456-426614174000.pdf')), /本站上传/);
});

test('上传授权只按当前账套内业务引用、文档类型和 imageUrl 精确判定模板图片', () => {
  const source = readFileSync('src/lib/upload-access.ts', 'utf8');
  assert.match(source, /docType:\s*\{\s*in:\s*permittedDocTypes\s*\}/);
  assert.match(source, /\.filter\(\(entry\) => entry\.permissions\.some\(\(permission\) => hasPermission\(user, permission\)\)\)/);
  assert.match(source, /type === 'image'[\s\S]*?\.imageUrl/);
  assert.match(source, /customers\.statement/);
  assert.match(source, /finance\.pay/);
  assert.match(source, /isValidTenantSchema\(tenantSchema\)/);
});

test('销售与财务附件写入入口统一拒绝外链并使用附件白名单校验', () => {
  for (const route of [
    'src/app/api/sales/route.ts',
    'src/app/api/sales/[id]/route.ts',
    'src/app/api/finance/route.ts',
    'src/app/api/finance/orders/route.ts',
    'src/app/api/finance/orders/[id]/route.ts',
  ]) {
    const source = readFileSync(route, 'utf8');
    assert.match(source, /isValidAttachmentUploadReference/, `${route} must validate attachment references`);
    assert.match(source, /本站上传的图片或 PDF 文件/, `${route} must expose the same supported attachment policy`);
  }
  const financePatch = readFileSync('src/app/api/finance/orders/[id]/route.ts', 'utf8');
  assert.match(financePatch, /body\.attachments\.every\(isValidAttachmentUploadReference\)/);
});

test('商品创建与 PATCH 对商品图、规格图执行本站图片路径白名单校验', () => {
  const create = readFileSync('src/app/api/products/route.ts', 'utf8');
  const patch = readFileSync('src/app/api/products/[id]/route.ts', 'utf8');
  assert.match(create, /images:\s*z\.array\(z\.string\(\)\.refine\(isValidImageUploadReference/);
  assert.match(create, /image:\s*z\.string\(\)\.refine\(\(value\) => value === '' \|\| isValidImageUploadReference\(value\)/);
  assert.match(patch, /body\.images\.every\(isValidImageUploadReference\)/);
  assert.match(patch, /variant\.image[\s\S]*?!isValidImageUploadReference\(variant\.image\)/);
});

test('打印模板新增、导入与更新均校验布局中 imageUrl', () => {
  for (const route of [
    'src/app/api/print-templates/route.ts',
    'src/app/api/print-templates/[id]/route.ts',
    'src/app/api/print-templates/import/route.ts',
  ]) {
    assert.match(readFileSync(route, 'utf8'), /currentPrintTemplateLayoutError/);
  }
});
