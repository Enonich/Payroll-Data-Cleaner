import axios from 'axios';

const API_BASE_URL = '/api';

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Upload endpoints
export const uploadFile = async (file) => {
  const formData = new FormData();
  formData.append('file', file);
  const response = await api.post('/upload/', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
};

export const uploadMultipleFiles = async (files) => {
  const formData = new FormData();
  files.forEach((file) => formData.append('files', file));
  const response = await api.post('/upload/multiple', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
};

export const listFiles = async () => {
  const response = await api.get('/upload/');
  return response.data;
};

export const getFileInfo = async (fileId) => {
  const response = await api.get(`/upload/${fileId}`);
  return response.data;
};

export const selectFileSheet = async (fileId, sheetName) => {
  const response = await api.post(`/upload/${fileId}/sheet`, { sheet_name: sheetName });
  return response.data;
};

export const getFilePreview = async (fileId, rows = 100) => {
  const response = await api.get(`/upload/${fileId}/preview?rows=${rows}`);
  return response.data;
};

export const getFileData = async (fileId, offset = 0, limit = 0) => {
  const response = await api.get(`/upload/${fileId}/data?offset=${offset}&limit=${limit}`);
  return response.data;
};

export const getFileColumns = async (fileId) => {
  const response = await api.get(`/upload/${fileId}/columns`);
  return response.data;
};

export const deleteFile = async (fileId) => {
  const response = await api.delete(`/upload/${fileId}`);
  return response.data;
};

// Cleaning endpoints
export const cleanData = async (options) => {
  const response = await api.post('/cleaning/clean', options);
  return response.data;
};

export const normalizeStaffIds = async (fileId, idColumn) => {
  const response = await api.post('/cleaning/normalize-ids', {
    file_id: fileId,
    id_column: idColumn,
  });
  return response.data;
};

export const cleanCurrencyColumns = async (fileId, columns) => {
  const response = await api.post('/cleaning/clean-currency', {
    file_id: fileId,
    columns: columns,
  });
  return response.data;
};

export const normalizeGrades = async (fileId, gradeColumn) => {
  const response = await api.post('/cleaning/normalize-grades', {
    file_id: fileId,
    grade_column: gradeColumn,
  });
  return response.data;
};

export const applyColumnOperations = async (fileId, operations, stripColumnNames = false) => {
  const response = await api.post('/cleaning/apply-operations', {
    file_id: fileId,
    operations,
    strip_column_names: stripColumnNames,
  });
  return response.data;
};

export const getColumnValues = async (fileId, column) => {
  const response = await api.get(
    `/cleaning/${fileId}/column-values/${encodeURIComponent(column)}`
  );
  return response.data;
};

export const matchSteps = async (options) => {
  const response = await api.post('/cleaning/match-steps', options);
  return response.data;
};

export const detectColumnTypes = async (fileId) => {
  const response = await api.get(`/cleaning/${fileId}/detect-types`);
  return response.data;
};

export const enrichIdsByName = async (options) => {
  const response = await api.post('/cleaning/enrich-ids-by-name', options);
  return response.data;
};

export const updateRows = async (fileId, updates) => {
  const response = await api.post('/cleaning/update-rows', {
    file_id: fileId,
    updates,
  });
  return response.data;
};

export const deleteRows = async (fileId, rowIndices) => {
  const response = await api.post('/cleaning/delete-rows', {
    file_id: fileId,
    row_indices: rowIndices,
  });
  return response.data;
};


export const reorderColumns = async (fileId, columnOrder) => {
  const response = await api.post('/cleaning/reorder-columns', {
    file_id: fileId,
    column_order: columnOrder,
  });
  return response.data;
};

export const deleteColumn = async (fileId, columnName) => {
  const response = await api.post('/cleaning/delete-column', {
    file_id: fileId,
    column_name: columnName,
  });
  return response.data;
};

export const addFormulaColumn = async (options) => {
  const response = await api.post('/cleaning/add-formula-column', options);
  return response.data;
};

export const fillSequence = async (options) => {
  const response = await api.post('/cleaning/fill-sequence', options);
  return response.data;
};

export const addColumn = async (fileId, columnName, referenceColumn = null, position = 'end') => {
  const response = await api.post('/cleaning/add-column', {
    file_id: fileId,
    column_name: columnName,
    reference_column: referenceColumn,
    position,
  });
  return response.data;
};

// Comparison endpoints
export const compareSalaries = async (options) => {
  const response = await api.post('/comparison/salary', options);
  return response.data;
};

export const compareEmployeePresence = async (options) => {
  const response = await api.post('/comparison/employees', options);
  return response.data;
};

export const compareEmployeeData = async (options) => {
  const response = await api.post('/comparison/employee-data', options);
  return response.data;
};

export const dropBlankBasicSalaryRows = async (fileId) => {
  const response = await api.post('/comparison/drop-blank-basic-salary', { file_id: fileId });
  return response.data;
};

export const generateAllowanceFiles = async (options) => {
  const response = await api.post('/comparison/generate-allowances', options);
  return response.data;
};

export const identifyColumns = async (fileId) => {
  const response = await api.get(`/comparison/${fileId}/identify-columns`);
  return response.data;
};

// Reconciliation endpoints
export const listReconciliationRuns = async () => {
  const response = await api.get('/reconciliation/');
  return response.data;
};

export const getDashboardSummary = async () => {
  const response = await api.get('/reconciliation/dashboard/summary');
  return response.data;
};

export const getReconciliationRun = async (runId) => {
  const response = await api.get(`/reconciliation/${runId}`);
  return response.data;
};

export const applyReconciliationAction = async (runId, issueId, action, note = '', actor = '') => {
  const response = await api.post(`/reconciliation/${runId}/issues/${issueId}/action`, {
    action,
    note,
    actor,
  });
  return response.data;
};

export const applyBulkReconciliationAction = async (runId, issueIds, action, note = '', actor = '') => {
  const response = await api.post(`/reconciliation/${runId}/issues/bulk/action`, {
    issue_ids: issueIds,
    action,
    note,
    actor,
  });
  return response.data;
};

export const exportApprovedReconciliationUpdates = async (runId) => {
  const response = await api.post(`/reconciliation/${runId}/export-approved`);
  return response.data;
};

export const exportRoleDifferences = async (runId) => {
  const response = await api.post(`/reconciliation/${runId}/export-role-differences`);
  return response.data;
};

export const exportInvestigatedDifferences = async (runId, employeeIds, issueIds = []) => {
  const response = await api.post(`/reconciliation/${runId}/export-investigated-differences`, {
    employee_ids: employeeIds,
    issue_ids: issueIds,
  }, { responseType: 'blob' });
  return response;
};

export const getReconciliationReport = async (runId) => {
  const response = await api.get(`/reconciliation/${runId}/report`);
  return response.data;
};

export const exportReconciliationReport = async (runId) => {
  const response = await api.post(`/reconciliation/${runId}/report/export`);
  return response.data;
};

export const getEmployeeBundle = async (runId, employeeId, config = {}) => {
  const response = await api.get(`/reconciliation/${runId}/employee/${encodeURIComponent(employeeId)}`, config);
  return response.data;
};

export const investigateEmployee = async (runId, employeeId, config = {}) => {
  const response = await api.post(`/reconciliation/${runId}/employee/${encodeURIComponent(employeeId)}/investigate`, undefined, config);
  return response.data;
};

// Export endpoints
export const downloadCsv = (fileId, filename) => {
  const params = filename ? `?filename=${filename}` : '';
  return `${API_BASE_URL}/export/${fileId}/csv${params}`;
};

export const downloadExcel = (fileId, filename) => {
  const params = filename ? `?filename=${filename}` : '';
  return `${API_BASE_URL}/export/${fileId}/excel${params}`;
};

export const getFileStats = async (fileId) => {
  const response = await api.get(`/export/${fileId}/stats`);
  return response.data;
};

// Column Definitions endpoints
export const getColumnDefinitions = async () => {
  const response = await api.get('/column-definitions/');
  return response.data;
};

export const addColumnDefinitionEntry = async (entry) => {
  const response = await api.post('/column-definitions/entries', entry);
  return response.data;
};

export const replaceColumnDefinitions = async (definitions) => {
  const response = await api.put('/column-definitions/', definitions);
  return response.data;
};

// Job lifecycle endpoints
export const createJob = async (payload) => {
  const response = await api.post('/jobs/', payload);
  return response.data;
};

export const listJobs = async () => {
  const response = await api.get('/jobs/');
  return response.data;
};

export const getJob = async (jobId) => {
  const response = await api.get(`/jobs/${jobId}`);
  return response.data;
};

export const getJobPreview = async (jobId, rows = 100, onlyFlagged = false) => {
  const response = await api.get(`/jobs/${jobId}/preview?rows=${rows}&only_flagged=${onlyFlagged}`);
  return response.data;
};

export const fixJob = async (jobId, payload) => {
  const response = await api.post(`/jobs/${jobId}/fix`, payload);
  return response.data;
};

export const downloadJobOutput = (jobId) => `${API_BASE_URL}/jobs/${jobId}/download`;

export default api;
