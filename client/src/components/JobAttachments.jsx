import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useAdmin } from '../auth/AdminContext';

const ACCEPT = '.jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,image/*';
const MAX_BYTES = 15 * 1024 * 1024;

function fmtSize(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}

function fmtWhen(s) {
  if (!s) return '';
  const d = new Date(String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toUpperCase() : 'FILE';
}

const isImage = (a) => String(a.mime_type || '').startsWith('image/') && !/hei[cf]/i.test(a.mime_type);

/** Thumbnail for an image attachment (loaded with the login token). */
function Thumb({ jobId, att }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let alive = true;
    let objectUrl;
    api.jobs
      .attachmentBlob(jobId, att.id)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (alive) setUrl(objectUrl);
      })
      .catch(() => {});
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [jobId, att.id]);
  return url ? <img src={url} alt={att.original_name} /> : <span className="att-icon">…</span>;
}

/**
 * "Files & photos" on the job page: add photos, PDFs and documents to a job, view, download, remove.
 */
export default function JobAttachments({ jobId }) {
  const { admin } = useAdmin();
  const [items, setItems] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [errors, setErrors] = useState([]);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
  const canManage = !!admin?.permissions?.can_manage_team_members;

  useEffect(() => {
    if (!jobId) return;
    api.jobs
      .attachments(jobId)
      .then(setItems)
      .catch((e) => {
        setItems([]);
        setErrors([e.message]);
      });
  }, [jobId]);

  const upload = async (fileList) => {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const problems = [];
    setErrors([]);
    for (const [i, f] of files.entries()) {
      if (f.size > MAX_BYTES) {
        problems.push(`${f.name}: too big (15 MB max).`);
        continue;
      }
      setBusy(files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${f.name}…` : `Uploading ${f.name}…`);
      try {
        setItems(await api.jobs.uploadAttachment(jobId, f, note.trim()));
      } catch (e) {
        problems.push(`${f.name}: ${e.message}`);
      }
    }
    setErrors(problems);
    setBusy('');
    setNote('');
    if (inputRef.current) inputRef.current.value = '';
  };

  const open = async (att, download) => {
    try {
      const blob = await api.jobs.attachmentBlob(jobId, att.id);
      const url = URL.createObjectURL(blob);
      if (download) {
        const a = document.createElement('a');
        a.href = url;
        a.download = att.original_name;
        a.click();
      } else if (!window.open(url, '_blank', 'noopener,noreferrer')) {
        window.location.assign(url);
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      alert(e.message);
    }
  };

  const remove = async (att) => {
    if (!confirm(`Remove ${att.original_name}?`)) return;
    try {
      setItems(await api.jobs.deleteAttachment(jobId, att.id));
    } catch (e) {
      alert(e.message);
    }
  };

  return (
    <div className="card job-attachments">
      <div className="att-head">
        <h3 style={{ margin: 0 }}>
          Files &amp; photos{items?.length ? <span className="att-count">{items.length}</span> : null}
        </h3>
      </div>
      <div
        className={`att-drop${dragging ? ' att-drop-active' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          upload(e.dataTransfer.files);
        }}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          style={{ display: 'none' }}
          onChange={(e) => upload(e.target.files)}
        />
        <button type="button" className="btn primary" disabled={!!busy} onClick={() => inputRef.current?.click()}>
          + Add files
        </button>
        <input
          type="text"
          className="att-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Caption (optional), e.g. Damage on arrival"
          maxLength={200}
          disabled={!!busy}
        />
        <span className="att-hint">or drag files here · photos, PDF, Word, Excel · 15 MB max</span>
      </div>
      {busy && <div className="att-busy">{busy}</div>}
      {errors.length > 0 && (
        <div className="att-error">
          {errors.length > 1 && <strong>{errors.length} files were not added:</strong>}
          {errors.map((m) => (
            <div key={m}>{m}</div>
          ))}
        </div>
      )}
      {items && items.length === 0 && !busy && <p className="att-empty">No files yet.</p>}
      {items && items.length > 0 && (
        <ul className="att-grid">
          {items.map((a) => {
            const canRemove = canManage || Number(a.uploaded_by_admin_user_id) === Number(admin?.id);
            return (
              <li key={a.id} className="att-item">
                <button type="button" className="att-preview" onClick={() => open(a)} title={`Open ${a.original_name}`}>
                  {isImage(a) ? <Thumb jobId={jobId} att={a} /> : <span className="att-icon">{extOf(a.original_name)}</span>}
                </button>
                <div className="att-meta">
                  <div className="att-name" title={a.original_name}>
                    {a.original_name}
                  </div>
                  {a.note && <div className="att-caption">{a.note}</div>}
                  <div className="att-sub">
                    {fmtSize(a.size_bytes)} · {a.uploaded_by || 'Unknown'} · {fmtWhen(a.created_at)}
                  </div>
                  <div className="att-actions">
                    <button type="button" className="att-link" onClick={() => open(a)}>
                      Open
                    </button>
                    <button type="button" className="att-link" onClick={() => open(a, true)}>
                      Download
                    </button>
                    {canRemove && (
                      <button type="button" className="att-link att-remove" onClick={() => remove(a)}>
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
