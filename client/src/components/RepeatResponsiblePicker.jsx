/** Checkbox list of employees responsible for a repeat job (cost splits equally among them). */
export default function RepeatResponsiblePicker({ users, selectedIds, onChange, disabled, required }) {
  const selected = new Set((selectedIds || []).map(Number));
  const toggle = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };
  return (
    <div className="form-group">
      <label>
        Employees responsible{required ? ' *' : ''}
      </label>
      <p style={{ margin: '0 0 0.5rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
        The repeat-job cost is split equally among the people ticked here. It only counts in Team Stats (Repeat work)
        after this job is closed.
      </p>
      {!users?.length ? (
        <p style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>No active employees to choose from.</p>
      ) : (
        <div className="repeat-responsible-list">
          {users.map((u) => (
            <label key={u.id} className="repeat-responsible-item">
              <input
                type="checkbox"
                checked={selected.has(Number(u.id))}
                disabled={disabled}
                onChange={() => toggle(Number(u.id))}
              />
              <span>
                {u.display_name || u.username}
                {u.is_mechanic ? <span className="repeat-responsible-role"> mechanic</span> : null}
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
