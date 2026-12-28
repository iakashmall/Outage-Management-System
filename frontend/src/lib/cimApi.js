// CIM uploads of the GIS team: the control room's side (list, comparison, decision). Contract: docs/CIM_UPLOAD_API.md.
// Every decision carries the revision the user was looking at; the server answers 409 when it is not the current one.
import { req, download } from './api.js';

const enc = encodeURIComponent;
const query = (o) => {
  const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null && v !== false).map(([k, v]) => [k, v === true ? '1' : v]));
  return p.size ? `?${p}` : '';
};

export const cimApi = {
  list: ({ status = 'open', limit = 50, offset = 0 } = {}) => req('GET', `/cim-approvals${query({ status, limit, offset })}`), // { uploads, total, pending }
  get: (id) => req('GET', `/cim-approvals/${enc(id)}`), // { upload, history }
  // { change, item_type, q, clears, limit, offset } -> { total, changes }
  changes: (id, params) => req('GET', `/cim-approvals/${enc(id)}/changes${query(params)}`),
  approve: (id, { revision, confirm, note }) => req('POST', `/cim-approvals/${enc(id)}/approve`, { revision, confirm, note: note || undefined }),
  reject: (id, { revision, status_message }) => req('POST', `/cim-approvals/${enc(id)}/reject`, { revision, status_message }),
  recheck: (id) => req('POST', `/cim-approvals/${enc(id)}/recheck`),
  file: (id, name) => download(`/cim-approvals/${enc(id)}/file`, name || `${id}.xml`),
};
