export type CustomerEditForm = {
  name: string;
  contact: string;
  phone: string;
  address: string;
  creditLimit?: string;
  paymentTerms: string;
  remark: string;
};

export type CustomerCreateForm = {
  name: string;
  phone: string;
  contact: string;
  address: string;
  creditLimit: string;
  debtBalance: string;
  paymentTerms: string;
  remark: string;
};

export function buildCustomerEditPayload(form: CustomerEditForm, canEditCustomerDebt: boolean) {
  const payload: Record<string, string | number | null> = {
    name: form.name.trim(),
    contact: form.contact.trim() || null,
    phone: form.phone.trim() || null,
    address: form.address.trim() || null,
    paymentTerms: form.paymentTerms.trim() || null,
    remark: form.remark.trim() || null,
  };
  if (canEditCustomerDebt) payload.creditLimit = Number(form.creditLimit ?? '') || 0;
  return payload;
}

export function buildCustomerCreatePayload(form: CustomerCreateForm, canEditCustomerDebt: boolean) {
  const payload: Record<string, string | number> = {
    name: form.name,
    phone: form.phone,
    contact: form.contact,
    address: form.address,
    paymentTerms: form.paymentTerms,
    remark: form.remark,
  };
  if (canEditCustomerDebt) {
    payload.creditLimit = Number(form.creditLimit) || 0;
    payload.debtBalance = Number(form.debtBalance) || 0;
  }
  return payload;
}
