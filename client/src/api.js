const API_ENV = typeof import.meta !== 'undefined' ? String(import.meta.env?.VITE_API_URL || '').trim() : '';

/** Local dev uses `/api` (Vite proxy). Production VITE_API_URL is the Railway host, with or without `/api`. */
function resolveApiBase() {
  if (!API_ENV) return '/api';
  const root = API_ENV.replace(/\/+$/, '');
  return root.endsWith('/api') ? root : `${root}/api`;
}

const API = resolveApiBase();

/** Abort hung list/auth calls so pages leave "Loading…" instead of waiting forever. */
const DEFAULT_FETCH_TIMEOUT_MS = Number(
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_TIMEOUT_MS) || 20000,
);

async function request(path, options = {}) {
  const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;

  const { timeoutMs, signal: userSignal, ...fetchOptions } = options;
  const ms =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : Number.isFinite(DEFAULT_FETCH_TIMEOUT_MS) && DEFAULT_FETCH_TIMEOUT_MS > 0
        ? DEFAULT_FETCH_TIMEOUT_MS
        : 20000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (userSignal) {
    if (userSignal.aborted) controller.abort();
    else userSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let res;
  try {
    res = await fetch(API + path, {
      headers,
      ...fetchOptions,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      throw new Error('Request timed out. The API may be busy — try again in a moment.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      window.localStorage.removeItem('admin_token');
    }
    throw new Error(data.error || res.statusText);
  }
  return data;
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) }),
  put: (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body) }),
  patch: (path, body) => request(path, { method: 'PATCH', body: JSON.stringify(body) }),
  delete: (path) => request(path, { method: 'DELETE' }),

  admin: {
    login: (body) => api.post('/admin/login', body),
    logout: () => api.post('/admin/logout', {}),
    me: () => api.get('/admin/me'),
    changePassword: (body) => api.post('/admin/change-password', body),
    workshopSettings: {
      get: () => api.get('/admin/workshop-settings'),
      update: (body) => api.patch('/admin/workshop-settings', body),
    },
    users: {
      list: () => api.get('/admin/users'),
      assignable: () => api.get('/admin/users/assignable'),
      create: (body) => api.post('/admin/users', body),
      update: (id, body) => api.patch(`/admin/users/${id}`, body),
    },
    teamStats: (params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      if (params?.include_inactive) sp.set('include_inactive', '1');
      if (params?.admin_user_id != null && params.admin_user_id !== '') sp.set('admin_user_id', String(params.admin_user_id));
      const qs = sp.toString();
      return api.get('/admin/team-stats' + (qs ? `?${qs}` : ''));
    },
    teamStatsParts: (adminUserId, params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      const qs = sp.toString();
      return api.get(`/admin/team-stats/${adminUserId}/parts` + (qs ? `?${qs}` : ''));
    },
    teamStatsHours: (adminUserId, params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      const qs = sp.toString();
      return api.get(`/admin/team-stats/${adminUserId}/hours` + (qs ? `?${qs}` : ''));
    },
    teamStatsRepeatWork: (adminUserId, params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      const qs = sp.toString();
      return api.get(`/admin/team-stats/${adminUserId}/repeat-work` + (qs ? `?${qs}` : ''));
    },
    teamStatsErrors: (adminUserId, params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      const qs = sp.toString();
      return api.get(`/admin/team-stats/${adminUserId}/errors` + (qs ? `?${qs}` : ''));
    },
    teamStatsPartsBoard: () => api.get('/admin/team-stats/parts-board'),
    logTeamError: (body) => api.post('/admin/team-stats/errors', body),
    logTeamPositive: (body) => api.post('/admin/team-stats/positives', body),
    teamPositives: (adminUserId, params) => {
      const qs = params?.from && params?.to ? `?from=${params.from}&to=${params.to}` : '';
      return api.get(`/admin/team-stats/${adminUserId}/positives${qs}`);
    },
    deleteTeamPositive: (id) => api.delete(`/admin/team-stats/positives/${id}`),
    /** Weekly report PDF (as a Blob) for { from, to, admin_user_id? }. */
    weeklyReportPdf: async ({ from, to, admin_user_id }) => {
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
      const qs = new URLSearchParams({ from, to });
      if (admin_user_id) qs.set('admin_user_id', String(admin_user_id));
      const res = await fetch(`${API}/admin/team-stats/weekly-report?${qs}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || res.statusText);
      }
      return res.blob();
    },
    deleteTeamError: (errorId) => api.delete(`/admin/team-stats/errors/${errorId}`),
  },

  attendance: {
    events: (params) => {
      const sp = new URLSearchParams();
      if (params?.limit != null) sp.set('limit', String(params.limit));
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      if (params?.admin_user_id != null) sp.set('admin_user_id', String(params.admin_user_id));
      const qs = sp.toString();
      return api.get('/attendance/events' + (qs ? `?${qs}` : ''));
    },
    clockedIn: () => api.get('/attendance/clocked-in'),
  },

  customers: {
    list: (qOrParams) => {
      const sp = new URLSearchParams();
      if (typeof qOrParams === 'string') {
        if (qOrParams) sp.set('q', qOrParams);
      } else if (qOrParams && typeof qOrParams === 'object') {
        if (qOrParams.q) sp.set('q', qOrParams.q);
        if (qOrParams.limit != null) sp.set('limit', String(qOrParams.limit));
        if (qOrParams.offset != null) sp.set('offset', String(qOrParams.offset));
      }
      const qs = sp.toString();
      return api.get('/customers' + (qs ? `?${qs}` : ''));
    },
    get: (id) => api.get(`/customers/${id}`),
    vehicles: (id) => api.get(`/customers/${id}/vehicles`),
    create: (data) => api.post('/customers', data),
    update: (id, data) => api.patch(`/customers/${id}`, data),
    delete: (id) => api.delete(`/customers/${id}`),
    portalLink: (id) => api.post(`/customers/${id}/portal-link`, {}),
  },
  vehicles: {
    list: (params) => {
      const sp = new URLSearchParams();
      if (params?.q) sp.set('q', params.q);
      if (params?.customer_id) sp.set('customer_id', params.customer_id);
      if (params?.limit != null) sp.set('limit', String(params.limit));
      if (params?.offset != null) sp.set('offset', String(params.offset));
      return api.get('/vehicles' + (sp.toString() ? '?' + sp : ''));
    },
    get: (id) => api.get(`/vehicles/${id}`),
    create: (data) => api.post('/vehicles', data),
    update: (id, data) => api.patch(`/vehicles/${id}`, data),
    serviceHistory: (id) => api.get(`/vehicles/${id}/service-history`),
    delete: (id) => api.delete(`/vehicles/${id}`),
  },
  jobs: {
    followUps: () => api.get('/jobs/follow-ups'),
    markFollowedUp: (id, body) => api.post(`/jobs/${id}/follow-up`, body || {}),
    list: (params) => {
      const sp = new URLSearchParams();
      if (params?.status) sp.set('status', params.status);
      if (params?.q) sp.set('q', params.q);
      if (params?.scope) sp.set('scope', params.scope);
      if (params?.limit != null) sp.set('limit', String(params.limit));
      if (params?.offset != null) sp.set('offset', String(params.offset));
      return api.get('/jobs' + (sp.toString() ? '?' + sp : ''));
    },
    get: (id) => api.get(`/jobs/${id}`),
    repeatReasons: () => api.get('/jobs/repeat-reasons'),
    setRepeatReason: (id, repeat_reason, repeat_reason_notes) =>
      api.put(`/jobs/${id}/repeat-reason`, { repeat_reason, repeat_reason_notes }),
    setRepeatResponsibles: (id, admin_user_ids) =>
      api.put(`/jobs/${id}/repeat-responsibles`, { admin_user_ids }),
    forRepeatLink: (q) => {
      const qs = q != null && String(q).trim() !== '' ? `?q=${encodeURIComponent(String(q).trim())}` : '';
      return api.get(`/jobs/for-repeat-link${qs}`);
    },
    create: (data) => api.post('/jobs', data),
    createFromQuote: (body) => api.post('/jobs/from-quote', body),
    update: (id, data) => api.patch(`/jobs/${id}`, data),
    addTestDrive: (jobId, body) => api.post(`/jobs/${jobId}/test-drives`, body),
    gateList: () => api.get('/jobs/gate'),
    gateLog: (jobId, body) => api.post(`/jobs/gate/${jobId}/test-drive`, body),
    deleteTestDrive: (jobId, tdId) => api.delete(`/jobs/${jobId}/test-drives/${tdId}`),
    updateTestDrive: (jobId, tdId, body) => api.patch(`/jobs/${jobId}/test-drives/${tdId}`, body),
    createQuote: (id) => api.post(`/jobs/${id}/quote`, {}),
    createInvoice: (id) => api.post(`/jobs/${id}/invoice`, {}),
    moveApprovedQuoteLines: (id) => api.post(`/jobs/${id}/invoice/move-approved-quote-lines`, {}),
    setVehicleTested: (id, done) => api.patch(`/jobs/${id}/vehicle-tested`, { done }),
    /** Sets quote_prepared_at once (first Send quote) for time-to-quote reporting. */
    recordQuotePrepared: (id) => api.post(`/jobs/${id}/quote-prepared`, {}),
    addTimeLog: (jobId, body) => api.post(`/jobs/${jobId}/time-logs`, body),
    addIdleTimeLog: (body) => api.post('/jobs/time-logs/idle', body),
    deleteTimeLog: (jobId, logId) => api.delete(`/jobs/${jobId}/time-logs/${logId}`),
    deleteIdleTimeLog: (logId) => api.delete(`/jobs/time-logs/idle/${logId}`),
    forTimeLog: (q) => api.get('/jobs/for-time-log' + (q ? `?q=${encodeURIComponent(q)}` : '')),
    confirmTip: (jobId, tipId, amount) => api.post(`/jobs/${jobId}/tips/${tipId}/confirm`, amount != null ? { amount } : {}),
    rejectTip: (jobId, tipId, reason) => api.post(`/jobs/${jobId}/tips/${tipId}/reject`, { reason }),
    addExternalMechanic: (jobId, name) => api.post(`/jobs/${jobId}/external-mechanics`, { name }),
    removeExternalMechanic: (jobId, extId) => api.delete(`/jobs/${jobId}/external-mechanics/${extId}`),
    setMechanics: (jobId, admin_user_ids) => api.put(`/jobs/${jobId}/mechanics`, { admin_user_ids }),
    myTimeLogs: (date) => api.get('/jobs/time-logs/mine' + (date ? `?date=${encodeURIComponent(date)}` : '')),
    attachments: (jobId) => api.get(`/jobs/${jobId}/attachments`),
    /** Upload one file (the body is the file itself). Returns the updated list. */
    uploadAttachment: async (jobId, file, note) => {
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
      const qs = new URLSearchParams({ filename: file.name });
      if (note) qs.set('note', note);
      const res = await fetch(API + `/jobs/${encodeURIComponent(jobId)}/attachments?${qs}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      return data;
    },
    /** Fetch a file with the login token and return it as a Blob (for previews / opening). */
    attachmentBlob: async (jobId, attId) => {
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
      const res = await fetch(API + `/jobs/${encodeURIComponent(jobId)}/attachments/${attId}/file`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || res.statusText);
      }
      return res.blob();
    },
    deleteAttachment: (jobId, attId) => api.delete(`/jobs/${jobId}/attachments/${attId}`),
    downloadJobSummaryPdf: async (jobId) => {
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(API + `/jobs/${encodeURIComponent(jobId)}/summary-pdf`, { method: 'GET', headers });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) window.localStorage.removeItem('admin_token');
        throw new Error(data.error || res.statusText);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (!opened) {
        const a = document.createElement('a');
        a.href = url;
        a.download = `JobSummary_${jobId}.pdf`;
        a.rel = 'noopener';
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    },
    downloadTasksPdf: async (jobId) => {
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('admin_token') : null;
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(API + `/jobs/${encodeURIComponent(jobId)}/tasks-pdf`, { method: 'GET', headers });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) window.localStorage.removeItem('admin_token');
        throw new Error(data.error || res.statusText);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (!opened) {
        const a = document.createElement('a');
        a.href = url;
        a.download = `JobTasks_${jobId}.pdf`;
        a.rel = 'noopener';
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    },
  },
  invoices: {
    list: (params) => {
      const sp = new URLSearchParams();
      if (params?.type) sp.set('type', params.type);
      if (params?.status) sp.set('status', params.status);
      if (params?.job_id) sp.set('job_id', params.job_id);
      if (params?.q) sp.set('q', params.q);
      if (params?.limit != null) sp.set('limit', String(params.limit));
      if (params?.offset != null) sp.set('offset', String(params.offset));
      return api.get('/invoices' + (sp.toString() ? '?' + sp : ''));
    },
    myAssignedReceipts: () => api.get('/invoices/assigned-receipts/mine'),
    get: (id) => api.get(`/invoices/${id}`),
    create: (data) => api.post('/invoices', data),
    update: (id, data) => api.patch(`/invoices/${id}`, data),
    addPayment: (id, data) => api.post(`/invoices/${id}/payments`, data),
    confirmPaymentClaim: (invId, claimId, amount) =>
      api.post(`/invoices/${invId}/payment-claims/${claimId}/confirm`, amount != null ? { amount } : {}),
    rejectPaymentClaim: (invId, claimId, reason) =>
      api.post(`/invoices/${invId}/payment-claims/${claimId}/reject`, { reason }),
    deletePayment: (invId, paymentId) => api.delete(`/invoices/${invId}/payments/${paymentId}`),
    reorderItems: (id, item_ids) => api.put(`/invoices/${id}/items/reorder`, { item_ids }),
    addItem: (invId, data) => api.post(`/invoices/${invId}/items`, data),
    updateItem: (invId, itemId, data) => api.patch(`/invoices/${invId}/items/${itemId}`, data),
    setItemProgress: (invId, itemId, stage, done) =>
      api.patch(`/invoices/${invId}/items/${itemId}/progress`, { stage, done }),
    deleteItem: (invId, itemId) => api.delete(`/invoices/${invId}/items/${itemId}`),
    listLpos: (invoiceId) => api.get(`/invoices/${invoiceId}/lpos`),
    createLpo: (invoiceId, body) => api.post(`/invoices/${invoiceId}/lpos`, body),
    updateLpo: (invoiceId, lpoId, body) => api.patch(`/invoices/${invoiceId}/lpos/${lpoId}`, body),
    approveLpo: (invoiceId, lpoId) => api.post(`/invoices/${invoiceId}/lpos/${lpoId}/approve`, {}),
    finalizeLpo: (invoiceId, lpoId) => api.post(`/invoices/${invoiceId}/lpos/${lpoId}/finalize`, {}),
    updateLpoLineReceipt: (invoiceId, lpoId, lineId, body) => api.patch(`/invoices/${invoiceId}/lpos/${lpoId}/lines/${lineId}/receipt`, body),
    deleteLpo: (invoiceId, lpoId) => api.delete(`/invoices/${invoiceId}/lpos/${lpoId}`),
    downloadLpoPDF: (invoiceId, lpoId) => {
      window.open(API + `/invoices/${invoiceId}/lpos/${lpoId}/print`, '_blank');
    },
    downloadIprPDF: (invoiceId, iprId) => {
      window.open(API + `/invoices/${invoiceId}/iprs/${iprId}/print`, '_blank');
    },
    listIprs: (invoiceId) => api.get(`/invoices/${invoiceId}/iprs`),
    createIpr: (invoiceId, body) => api.post(`/invoices/${invoiceId}/iprs`, body),
    updateIpr: (invoiceId, iprId, body) => api.patch(`/invoices/${invoiceId}/iprs/${iprId}`, body),
    approveIpr: (invoiceId, iprId) => api.post(`/invoices/${invoiceId}/iprs/${iprId}/approve`, {}),
    updateIprLineReceipt: (invoiceId, iprId, lineId, body) => api.patch(`/invoices/${invoiceId}/iprs/${iprId}/lines/${lineId}/receipt`, body),
    deleteIpr: (invoiceId, iprId) => api.delete(`/invoices/${invoiceId}/iprs/${iprId}`),
    finalizeIpr: (invoiceId, iprId) => api.post(`/invoices/${invoiceId}/iprs/${iprId}/finalize`, {}),
    downloadPDF: (id) => {
      const url = API + `/invoices/${id}/pdf`;
      window.open(url, '_blank');
    },
    copyToQuote: (id, body) => api.post(`/invoices/${id}/copy-to-quote`, body || {}),
  },
  lpoIpr: {
    summary: () => api.get('/lpo-ipr/summary'),
  },
  suppliers: {
    list: (q) => api.get(q ? `/suppliers?q=${encodeURIComponent(q)}` : '/suppliers'),
    get: (id) => api.get(`/suppliers/${id}`),
    create: (data) => api.post('/suppliers', data),
    update: (id, data) => api.patch(`/suppliers/${id}`, data),
    delete: (id) => api.delete(`/suppliers/${id}`),
    addPayment: (id, data) => api.post(`/suppliers/${id}/payments`, data),
    deletePayment: (supplierId, paymentId) => api.delete(`/suppliers/${supplierId}/payments/${paymentId}`),
  },
  partPrices: {
    /** Past prices for a part ({ q, invoice_id | job_id | vehicle_id }), grouped by supplier. */
    search: (params) => {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) if (v != null && v !== '') sp.set(k, v);
      return api.get(`/part-prices?${sp.toString()}`);
    },
  },
  stock: {
    list: (params) => {
      const sp = new URLSearchParams();
      if (params?.q) sp.set('q', params.q);
      const qs = sp.toString();
      return api.get('/stock' + (qs ? `?${qs}` : ''));
    },
    get: (id) => api.get(`/stock/${id}`),
    create: (data) => api.post('/stock', data),
    receiveLpo: (data) => api.post('/stock/receive-lpo', data),
    listStockLpos: () => api.get('/stock/lpos'),
    getStockLpo: (lpoId) => api.get(`/stock/lpos/${lpoId}`),
    updateStockLpo: (lpoId, data) => api.patch(`/stock/lpos/${lpoId}`, data),
    approveStockLpo: (lpoId) => api.post(`/stock/lpos/${lpoId}/approve`, {}),
    updateStockLpoLineReceipt: (lpoId, lineId, body) => api.patch(`/stock/lpos/${lpoId}/lines/${lineId}/receipt`, body),
    finalizeStockLpo: (lpoId) => api.post(`/stock/lpos/${lpoId}/finalize`, {}),
    deleteStockLpo: (lpoId) => api.delete(`/stock/lpos/${lpoId}`),
    downloadStockLpoPdf: (lpoId) => {
      window.open(API + `/stock/lpos/${lpoId}/print`, '_blank');
    },
    stockTake: (data) => api.post('/stock/stock-take', data),
    update: (id, data) => api.patch(`/stock/${id}`, data),
    delete: (id) => api.delete(`/stock/${id}`),
  },
  jobTypes: {
    list: () => api.get('/job-types'),
    get: (id) => api.get(`/job-types/${id}`),
    create: (data) => api.post('/job-types', data),
    update: (id, data) => api.patch(`/job-types/${id}`, data),
    delete: (id) => api.delete(`/job-types/${id}`),
  },
  reports: {
    dashboard: () => api.get('/reports/dashboard'),
    sales: (from, to) => api.get('/reports/sales' + (from && to ? `?from=${from}&to=${to}` : '')),
    feedback: (from, to) => {
      const sp = new URLSearchParams();
      if (from) sp.set('from', from);
      if (to) sp.set('to', to);
      const qs = sp.toString();
      return api.get('/reports/feedback' + (qs ? `?${qs}` : ''));
    },
    jobsFinancial: (params) => {
      const sp = new URLSearchParams();
      if (params?.from) sp.set('from', params.from);
      if (params?.to) sp.set('to', params.to);
      if (params?.date_basis) sp.set('date_basis', params.date_basis);
      const qs = sp.toString();
      return api.get('/reports/jobs-financial' + (qs ? `?${qs}` : ''));
    },
  },
  customerPortal: {
    get: (token) => api.get(`/customer-portal/${encodeURIComponent(token)}`),
    getDocument: (token, invoiceId) =>
      api.get(
        `/customer-portal/${encodeURIComponent(token)}/documents/${encodeURIComponent(invoiceId)}`,
      ),
    getJob: (token, jobId) =>
      api.get(`/customer-portal/${encodeURIComponent(token)}/jobs/${encodeURIComponent(jobId)}`),
    getVehicle: (token, vehicleId) =>
      api.get(`/customer-portal/${encodeURIComponent(token)}/vehicles/${encodeURIComponent(vehicleId)}`),
    /** Direct link to a quote / invoice PDF (opened by the browser, no login needed: the token is the key). */
    documentPdfUrl: (token, invoiceId) =>
      `${API}/customer-portal/${encodeURIComponent(token)}/documents/${encodeURIComponent(invoiceId)}/pdf`,
    approveItem: (token, quoteId, itemId, approved) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/quotes/${quoteId}/items/${itemId}/approve`, { approved }),
    /** Customer picks a new or second-hand part on a quote item that offers both. */
    chooseCondition: (token, quoteId, itemId, condition) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/quotes/${quoteId}/items/${itemId}/condition`, { condition }),
    /** Customer asks for a second-hand part on a quote item (requested: false cancels the request). */
    requestUsedPart: (token, quoteId, itemId, requested = true) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/quotes/${quoteId}/items/${itemId}/used-request`, { requested }),
    approveAllQuote: (token, quoteId) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/quotes/${quoteId}/approve-all`, {}),
    submitPaymentClaim: (token, invoiceId, data) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/invoices/${invoiceId}/payment-claims`, data),
    sendTip: (token, jobId, data) => api.post(`/customer-portal/${encodeURIComponent(token)}/jobs/${jobId}/tips`, data),
    submitRating: (token, jobId, rating, feedback) =>
      api.post(`/customer-portal/${encodeURIComponent(token)}/jobs/${jobId}/rating`, { rating, feedback }),
  },
};
