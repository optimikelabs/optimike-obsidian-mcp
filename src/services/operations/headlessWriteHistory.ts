export const headlessWriteHistorySchema = `
  CREATE TABLE IF NOT EXISTS headless_write_history (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    family TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    state TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    proof_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_headless_write_history_operation
    ON headless_write_history(family, operation_id, sequence);
`;

export const headlessRelocationHistoryTriggers = `
  CREATE TRIGGER IF NOT EXISTS headless_relocation_history_request
  AFTER INSERT ON headless_file_operations
  BEGIN
    INSERT INTO headless_write_history(family,operation_id,state,observed_at,proof_json)
      VALUES ('relocation',NEW.id,'requested',NEW.created_at,
        json_object('source',json_extract(NEW.payload,'$.intent.source'),
          'destination',json_extract(NEW.payload,'$.destination'),
          'beforeSha256',json_extract(NEW.payload,'$.beforeHash')));
    INSERT INTO headless_write_history(family,operation_id,state,observed_at)
      SELECT 'relocation',NEW.id,'failed',NEW.created_at WHERE NEW.phase = 'rejected';
  END;
  CREATE TRIGGER IF NOT EXISTS headless_relocation_history_transition
  AFTER UPDATE OF phase ON headless_file_operations WHEN OLD.phase != NEW.phase
  BEGIN
    INSERT INTO headless_write_history(family,operation_id,state,observed_at)
      VALUES ('relocation',NEW.id,
        CASE NEW.phase WHEN 'committed' THEN 'confirmed' WHEN 'applying' THEN 'applying'
          WHEN 'abandoned' THEN 'abandoned' ELSE 'failed' END,NEW.updated_at);
  END;
`;
