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

export const headlessMarkdownHistoryTriggers = `
  CREATE TRIGGER IF NOT EXISTS headless_markdown_history_request
  AFTER INSERT ON obsidian_note_replace_plans
  WHEN json_type(NEW.payload_json, '$.filesystem') = 'object'
  BEGIN
    INSERT INTO headless_write_history(family,operation_id,state,observed_at,proof_json)
      VALUES ('markdown',NEW.operation_id,'requested',NEW.created_at,
        json_object('path',json_extract(NEW.payload_json,'$.path'),
          'beforeSha256',json_extract(NEW.payload_json,'$.beforeSha256'),
          'afterSha256',json_extract(NEW.payload_json,'$.afterSha256')));
  END;
  CREATE TRIGGER IF NOT EXISTS headless_markdown_history_transition
  AFTER UPDATE OF status ON obsidian_note_replace_plans
  WHEN OLD.status != NEW.status AND json_type(NEW.payload_json, '$.filesystem') = 'object'
  BEGIN
    INSERT INTO headless_write_history(family,operation_id,state,observed_at,proof_json)
      VALUES ('markdown',NEW.operation_id,
        CASE NEW.status WHEN 'committed' THEN 'confirmed' WHEN 'outcome_unknown' THEN 'uncertain'
          WHEN 'applying' THEN 'applying' ELSE 'failed' END,NEW.updated_at,
        json_object('afterSha256',coalesce(json_extract(NEW.payload_json,'$.filesystem.stagedSha256'),
          json_extract(NEW.payload_json,'$.afterSha256'))));
  END;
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
