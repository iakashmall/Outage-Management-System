// Admin -> Network data (CIM): upload a substation file, see the check, import it, see the history.
// infra/cimUploads.js does the work (in a worker process). system_admin only.
//   POST /api/network/cim/uploads?region=haridwar&name=Laltaro_Pul_SS_GIS.xml   body: the XML file (raw bytes)
//   GET  /api/network/cim/uploads                    the latest 50, without the files
//   GET  /api/network/cim/uploads/:id                one, with its preview / result (the page polls this)
//   POST /api/network/cim/uploads/:id/import         import a checked file
import express, { Router } from 'express';
import { requireAuth, requireRole } from './auth.js';
import { CIM_REGIONS, MAX_UPLOAD_BYTES, CimUploadError, createUpload, getUpload, listUploads, requestImport } from '../infra/cimUploads.js';

export const CIM_UPLOAD_PATH = '/api/network/cim/uploads';

// The file arrives as raw bytes. Mount BEFORE the app-wide express.json() (index.js), like the intake parsers:
// the first parser that reads a body marks it parsed. Sign-in and role are checked first, so nobody else can make
// the server read up to 50 MB.
export function mountCimUploadParser(app) {
  app.post(CIM_UPLOAD_PATH, requireAuth, requireRole('system_admin'), express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }));
}

const actor = (req) => req.user?.username || 'unknown';
const fail = (res, e) => {
  if (e instanceof CimUploadError) return res.status(e.status).json({ error: e.code, message: e.message });
  throw e;
};
const idOf = (req) => (/^\d{1,18}$/.test(req.params.id) ? req.params.id : null);

export function networkCimRouter() {
  const r = Router();
  r.use(requireRole('system_admin'));

  r.get('/regions', (req, res) => res.json({ regions: CIM_REGIONS, maxBytes: MAX_UPLOAD_BYTES }));

  r.post('/uploads', async (req, res) => {
    try {
      const row = await createUpload({ region: String(req.query.region || ''), fileName: String(req.query.name || ''), buf: req.body, by: actor(req) });
      res.status(202).json({ upload: row });
    } catch (e) { fail(res, e); }
  });

  r.get('/uploads', async (req, res) => res.json({ uploads: await listUploads() }));

  r.get('/uploads/:id', async (req, res) => {
    const id = idOf(req);
    const row = id && await getUpload(id);
    if (!row) return res.status(404).json({ error: 'not_found', message: 'no such upload' });
    res.json({ upload: row });
  });

  r.post('/uploads/:id/import', async (req, res) => {
    try {
      const id = idOf(req);
      if (!id) throw new CimUploadError(404, 'not_found', 'no such upload');
      res.status(202).json({ upload: await requestImport(id, actor(req)) });
    } catch (e) { fail(res, e); }
  });
  return r;
}
