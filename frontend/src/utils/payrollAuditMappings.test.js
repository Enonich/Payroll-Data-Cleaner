import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMergedCatalog, inferPayrollMappingsForType } from './payrollAuditMappings.js';

const columns = [
  'Employee ID',
  'Basic Salary',
  'Taxable Allowance',
  'Income Tax',
  'Total Deductions',
  'Take Home',
];

test('allowance audit only auto-detects allowance fields', () => {
  const mappings = inferPayrollMappingsForType(columns, columns, 'allowances');

  assert.deepEqual(mappings.map(m => m.label), ['Taxable Allowance']);
  assert.deepEqual([...new Set(mappings.map(m => m.category))], ['allowances']);
});

test('deductions audit only auto-detects deduction fields', () => {
  const mappings = inferPayrollMappingsForType(columns, columns, 'deductions');

  assert.ok(mappings.every(m => m.category.includes('deductions')));
  assert.equal(mappings.some(m => m.category === 'earnings'), false);
  assert.equal(mappings.some(m => m.category === 'allowances'), false);
});

test('full audit keeps earnings, allowances, and deductions', () => {
  const mappings = inferPayrollMappingsForType(columns, columns, 'full');

  assert.ok(mappings.some(m => m.label === 'Basic Salary'));
  assert.ok(mappings.some(m => m.label === 'Taxable Allowance'));
  assert.ok(mappings.some(m => m.category.includes('deductions')));
  assert.ok(mappings.some(m => m.label === 'Take Home'));
});

const EBITS_HEADERS = [
  'Staff ID', 'Name', 'SSNIT', 'Branch', 'Ghana Card', 'Account', 'Basic', 'Non-tax Allow.', 'Taxable Allow.',
  'Total Emoluments', 'Tier 1 SSNIT Employee', 'Tier 2 Occupational Pension Employee',
  'Tier 3 Provident Fund Employee', 'Tax Relief', 'Taxable Salary', 'Income Tax', 'Loan', 'Other Deductions',
  'Total Deductions', 'Net Pay', 'Tier 1 SSNIT Employer', 'Tier 2 Occupational Pension Employer',
  'Tier 3 Provident Fund Employer',
];
const SALARY_SHEET_HEADERS = [
  'No.', 'Staff No.', 'Employee Name ', 'SSNIT No.                ', 'Branch', 'Department', 'Role', 'Grade',
  'Annual Basic', '\n Monthly Basic', 'Rent  Allow.', 'Utility Allow.', 'Meals  Allow.', 'Entert. Allow.',
  'Signing Allow.', 'Car/motor  Maint.', 'Fuel', 'Fuel Allow.', 'Transportation', 'Resp. Allow.', 'Risk  Allow.',
  'Total  Allowance', 'Total Monthly Gross', 'SSF (5.5%)', 'PF (5%)', 'Tax  Relief', 'Total Allowable',
  'Taxable Income ', 'Payable Tax ', 'SSF 13% ', 'P.F 7.5%', 'Total Ded.', 'Net Salary ', 'Account #',
  'SSNIT No.                .1', 'SSNIT NAMES', '0.135', '2nd Tier 5%', '12.5% PF', 'NIA NUMBER', 'TEKSOL NUMBERS',
];

test('pairs two differently-laid-out payroll files correctly', () => {
  const pairs = Object.fromEntries(
    inferPayrollMappingsForType(EBITS_HEADERS, SALARY_SHEET_HEADERS, 'full', buildMergedCatalog([
      { label: '5.5% SSF', aliases: ['ssnit employee'] },
      { label: '13% SSF', aliases: ['employer ssnit'] },
      { label: 'Provident Fund', aliases: ['provident fund', 'pf'], category: 'deductions' },
    ])).map(m => [m.label, [m.file1, m.file2]]),
  );

  assert.deepEqual(pairs['Basic Salary'], ['Basic', '\n Monthly Basic']);
  assert.deepEqual(pairs['Taxable Allowance'], ['Taxable Allow.', 'Total  Allowance']);
  assert.deepEqual(pairs['5.5% SSF'], ['Tier 1 SSNIT Employee', 'SSF (5.5%)']);
  assert.deepEqual(pairs['13% SSF'], ['Tier 1 SSNIT Employer', 'SSF 13% ']);
  assert.deepEqual(pairs['Provident Fund'], ['Tier 3 Provident Fund Employee', 'PF (5%)']);
  assert.deepEqual(pairs['Total Deductions'], ['Total Deductions', 'Total Ded.']);
  assert.deepEqual(pairs['Take Home'], ['Net Pay', 'Net Salary ']);
  assert.deepEqual(pairs['Income Tax'], ['Income Tax', 'Payable Tax ']);

  // Columns that were previously grabbed by unrelated fields must stay unmapped.
  const mapped = new Set(Object.values(pairs).flat());
  for (const column of ['SSNIT', 'Other Deductions', 'Non-tax Allow.', 'Employee Name ', 'Total Allowable', 'Rent  Allow.']) {
    assert.equal(mapped.has(column), false, `${JSON.stringify(column)} should not be mapped`);
  }
});

test('a column goes to the field it fits best, not the first field to ask', () => {
  const mappings = inferPayrollMappingsForType(
    ['Total Deductions'], ['Total Deductions'], 'deductions',
  );
  assert.deepEqual(mappings.map(m => m.label), ['Total Deductions']);
});

test('saved definitions add aliases to built-in fields instead of being dropped', () => {
  const catalog = buildMergedCatalog([{ label: 'basic salary', aliases: ['base pay'] }]);
  const basic = catalog.find(entry => entry.label === 'Basic Salary');
  assert.ok(basic.aliases.includes('base pay'));
  assert.equal(catalog.filter(entry => entry.label.toLowerCase() === 'basic salary').length, 1);
});
