import test from 'node:test';
import assert from 'node:assert/strict';

import { findBestColumn, scoreColumnMatch } from './columnMatching.js';

test('does not map monthly basic salary to an annual basic column', () => {
  const match = findBestColumn(
    ['Annual Basic'],
    ['basic salary', 'basic', 'monthly salary'],
    new Set(),
    'currency',
  );

  assert.equal(match, '');
});

test('does not map an SSNIT identifier to a contribution amount', () => {
  const match = findBestColumn(
    ['SSNIT No.                .1'],
    ['tier 1 ssnit employee'],
    new Set(),
    'currency',
  );

  assert.equal(match, '');
  assert.equal(scoreColumnMatch('SSNIT No. .1', ['tier 1 ssnit employee'], 'currency'), 0);
});

test('still maps a valid SSF contribution column', () => {
  const match = findBestColumn(
    ['SSF (5.5%)'],
    ['5.5% ssf', 'ssf 5.5'],
    new Set(),
    'currency',
  );

  assert.equal(match, 'SSF (5.5%)');
});

test('does not map TAX column to Taxable Allowance', () => {
  const match = findBestColumn(
    ['TAX'],
    ['taxable allowance', 'taxableallowance'],
    new Set(),
    'currency',
  );

  assert.equal(match, '');
  assert.equal(scoreColumnMatch('TAX', ['taxable allowance', 'taxableallowance'], 'currency'), 0);
});

test('correctly maps TAX column to Income Tax', () => {
  const match = findBestColumn(
    ['TAX'],
    ['income tax', 'incometax', 'paye', 'tax'],
    new Set(),
    'currency',
  );

  assert.equal(match, 'TAX');
});

test('correctly maps Total Allowance to Taxable Allowance aliases', () => {
  const match = findBestColumn(
    ['Total Allowance'],
    ['taxable allowance', 'taxableallowance', 'total allowance', 'totalallowance'],
    new Set(),
    'currency',
  );

  assert.equal(match, 'Total Allowance');
});
const currency = (columns, aliases) => findBestColumn(columns, aliases, new Set(), 'currency');

test('a generic shared word alone is not a match', () => {
  assert.equal(currency(['Total Allowable'], ['total deductions']), '');
  assert.equal(currency(['Other Deductions'], ['other allowance', 'allowance']), '');
  assert.equal(currency(['Non-tax Allow.'], ['utility allowance', 'utility alloc']), '');
  assert.equal(currency(['Fuel Allow.'], ['senior staff allowance', 'senior allowance']), '');
});

test('every meaningful word of the alias must be present', () => {
  assert.equal(currency(['SSNIT'], ['ssnit bonus']), '');
  assert.equal(currency(['Annual Basic'], ['annual bonus']), '');
});

test('rates and tier numbers must agree', () => {
  assert.equal(currency(['2nd Tier 5%'], ['1st tier (13.5%)', '1st tier']), '');
  assert.equal(currency(['Tier 2 Occupational Pension Employer'], ['3rd tier (15.5%)', 'tier 3']), '');
  assert.equal(currency(['12.5% PF'], ['11% pf']), '');
  assert.equal(currency(['P.F 7.5%'], ['7.5% pf']), 'P.F 7.5%');
});

test('employee and employer columns are never swapped', () => {
  assert.equal(currency(['Tier 1 SSNIT Employer'], ['ssnit employee', 'employee ssf']), '');
  assert.equal(currency(['Tier 1 SSNIT Employee'], ['employer ssnit']), '');
  assert.equal(currency(['PF (5%)'], ['staff pf', 'employee pf']), '');
  assert.equal(currency(['Tier 3 Provident Fund Employee'], ['staff provident']), 'Tier 3 Provident Fund Employee');
});

test('identifier and name columns never match an amount', () => {
  assert.equal(currency(['Employee Name '], ['tier 1 ssnit employee']), '');
  assert.equal(currency(['SSNIT NAMES'], ['bonus', 'ssnit bonus']), '');
});

test('written abbreviations and word endings still match', () => {
  assert.equal(currency(['Total Ded.'], ['total deductions']), 'Total Ded.');
  assert.equal(currency(['Resp. Allow.'], ['responsibility allowance']), 'Resp. Allow.');
  assert.equal(currency(['Entert. Allow.'], ['entertainment allowance']), 'Entert. Allow.');
  assert.equal(currency(['Meals  Allow.'], ['meal allowance']), 'Meals  Allow.');
  assert.equal(currency(['Transportation'], ['transport']), 'Transportation');
});

test('a whole word that only starts a glued alias is not a match', () => {
  assert.equal(currency(['Total Monthly Gross'], ['monthlysalary', 'monthly salary', 'basic']), '');
  assert.equal(currency(['\n Monthly Basic'], ['basic salary', 'basic', 'monthly salary']), '\n Monthly Basic');
});

test('a bare fraction header is read as a rate', () => {
  assert.equal(currency(['0.135'], ['13.5%']), '0.135');
});
