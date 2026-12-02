export function formatProductSpecification(
  spec: string | null | undefined,
  specLabel: string | null | undefined,
  hasMultiSpec: boolean,
  variants: ReadonlyArray<{ specName: string }> = [],
): string | null {
  const values = spec?.trim() || (hasMultiSpec ? variants.map((variant) => variant.specName.trim()).filter(Boolean).join(' / ') : '');
  const label = hasMultiSpec ? specLabel?.trim() || '' : '';
  return [label, values].filter(Boolean).join('：') || null;
}
