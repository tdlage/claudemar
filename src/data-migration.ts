import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { getPool, toMySQLDatetime } from "./database.js";
import { config } from "./config.js";
import { EVIDENCE_DIR, EVIDENCE_FILE_PREFIX } from "./upload-signer.js";
import { backfillErrors } from "./spanish/store.js";

const TABLE_DEFINITIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id CHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    token VARCHAR(255) NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_token (token)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_projects (
    user_id CHAR(36) NOT NULL,
    project_name VARCHAR(255) NOT NULL,
    PRIMARY KEY (user_id, project_name),
    INDEX idx_project (project_name),
    CONSTRAINT fk_up_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_agents (
    user_id CHAR(36) NOT NULL,
    agent_name VARCHAR(255) NOT NULL,
    PRIMARY KEY (user_id, agent_name),
    INDEX idx_agent (agent_name),
    CONSTRAINT fk_ua_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_project_tabs (
    user_id CHAR(36) NOT NULL,
    project_name VARCHAR(255) NOT NULL,
    tab_key VARCHAR(50) NOT NULL,
    PRIMARY KEY (user_id, project_name, tab_key),
    CONSTRAINT fk_uptab_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS run_configs (
    id CHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    command TEXT NOT NULL,
    working_directory TEXT NOT NULL,
    env_vars JSON NOT NULL DEFAULT ('{}'),
    project_name VARCHAR(255) NOT NULL,
    agent_name VARCHAR(255) NOT NULL DEFAULT '',
    proxy_domain VARCHAR(255) DEFAULT NULL,
    proxy_port INT UNSIGNED DEFAULT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS queue_items (
    seq_id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    id CHAR(36) NOT NULL,
    target_type VARCHAR(50) NOT NULL,
    target_name VARCHAR(255) NOT NULL,
    prompt LONGTEXT NOT NULL,
    source VARCHAR(50) NOT NULL,
    cwd TEXT NOT NULL,
    resume_session_id VARCHAR(255) DEFAULT NULL,
    model VARCHAR(100) DEFAULT NULL,
    plan_mode TINYINT(1) NOT NULL DEFAULT 0,
    permission_mode VARCHAR(20) DEFAULT NULL,
    agent_name VARCHAR(255) DEFAULT NULL,
    username VARCHAR(255) DEFAULT NULL,
    user_id CHAR(36) DEFAULT NULL,
    enqueued_at DATETIME NOT NULL,
    telegram_chat_id BIGINT DEFAULT NULL,
    skip_system_prompt TINYINT(1) NOT NULL DEFAULT 0,
    skip_isolation_instruction TINYINT(1) NOT NULL DEFAULT 0,
    effort VARCHAR(20) DEFAULT NULL,
    UNIQUE KEY uk_id (id),
    INDEX idx_target (target_type, target_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS session_names (
    session_id VARCHAR(255) PRIMARY KEY,
    name VARCHAR(255) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS session_name_counters (
    label VARCHAR(100) PRIMARY KEY,
    counter INT NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS schedules (
    id VARCHAR(36) PRIMARY KEY,
    agent VARCHAR(255) NOT NULL,
    cron VARCHAR(100) NOT NULL,
    cron_human TEXT NOT NULL,
    task TEXT NOT NULL,
    prompt TEXT DEFAULT NULL,
    created_by VARCHAR(8) DEFAULT NULL,
    created_by_user_id CHAR(36) DEFAULT NULL,
    script_path TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_agent (agent)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS execution_history (
    id CHAR(36) PRIMARY KEY,
    prompt LONGTEXT NOT NULL,
    target_type VARCHAR(50) NOT NULL,
    target_name VARCHAR(255) NOT NULL,
    agent_name VARCHAR(255) DEFAULT NULL,
    model VARCHAR(100) DEFAULT NULL,
    runtime VARCHAR(16) DEFAULT NULL,
    status VARCHAR(50) NOT NULL,
    started_at DATETIME(3) NOT NULL,
    completed_at DATETIME(3) DEFAULT NULL,
    cost_usd DECIMAL(12,6) NOT NULL DEFAULT 0,
    total_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
    duration_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
    source VARCHAR(50) NOT NULL,
    output LONGTEXT DEFAULT NULL,
    error TEXT DEFAULT NULL,
    session_id VARCHAR(255) DEFAULT NULL,
    plan_mode TINYINT(1) NOT NULL DEFAULT 0,
    username VARCHAR(255) DEFAULT NULL,
    user_id CHAR(36) DEFAULT NULL,
    INDEX idx_target (target_type, target_name),
    INDEX idx_started_at (started_at),
    INDEX idx_user_started (user_id, started_at),
    INDEX idx_target_started (target_type, target_name, started_at),
    INDEX idx_session_lookup (target_type, target_name, username, status, started_at),
    INDEX idx_agent_metrics (target_type, agent_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_secrets (
    id CHAR(36) PRIMARY KEY,
    agent_name VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    value TEXT NOT NULL,
    description TEXT NOT NULL,
    INDEX idx_agent (agent_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_secret_file_descriptions (
    agent_name VARCHAR(255) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    PRIMARY KEY (agent_name, filename)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_secrets (
    id CHAR(36) PRIMARY KEY,
    project_name VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    value TEXT NOT NULL,
    description TEXT NOT NULL,
    INDEX idx_project (project_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS project_secret_file_descriptions (
    project_name VARCHAR(255) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    PRIMARY KEY (project_name, filename)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_appearance (
    agent_name VARCHAR(255) PRIMARY KEY,
    color VARCHAR(16) DEFAULT NULL,
    emoji VARCHAR(16) DEFAULT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS google_drive_accounts (
    id CHAR(36) PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    email VARCHAR(320) NOT NULL,
    display_name VARCHAR(255) NOT NULL DEFAULT '',
    credentials TEXT NOT NULL,
    reauth_required TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY uk_owner_email (owner_id, email)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS drive_folders (
    id CHAR(36) PRIMARY KEY,
    target_type VARCHAR(16) NOT NULL DEFAULT 'agent',
    target_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    account_id CHAR(36) NOT NULL,
    folder_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    folder_name VARCHAR(1024) NOT NULL,
    drive_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
    local_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    access VARCHAR(8) NOT NULL DEFAULT 'read',
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    message TEXT DEFAULT NULL,
    file_count INT UNSIGNED NOT NULL DEFAULT 0,
    skipped_count INT UNSIGNED NOT NULL DEFAULT 0,
    total_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_synced_at DATETIME DEFAULT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY uk_target_folder (target_type, target_name, folder_id),
    UNIQUE KEY uk_target_local (target_type, target_name, local_name),
    INDEX idx_account (account_id),
    CONSTRAINT fk_df_account FOREIGN KEY (account_id) REFERENCES google_drive_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS integration_clients (
    provider VARCHAR(32) NOT NULL,
    client_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    redirect_uri VARCHAR(1024) NOT NULL,
    client_information TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (provider, client_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS integration_accounts (
    id CHAR(36) PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    provider VARCHAR(32) NOT NULL,
    external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    name VARCHAR(255) NOT NULL DEFAULT '',
    detail VARCHAR(320) NOT NULL DEFAULT '',
    client_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    credentials TEXT NOT NULL,
    reauth_required TINYINT(1) NOT NULL DEFAULT 0,
    refreshed_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY uk_owner_provider_external (owner_id, provider, external_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_integrations (
    id CHAR(36) PRIMARY KEY,
    agent_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    provider VARCHAR(32) NOT NULL,
    account_id CHAR(36) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY uk_agent_provider (agent_name, provider),
    INDEX idx_account (account_id),
    CONSTRAINT fk_ai_account FOREIGN KEY (account_id) REFERENCES integration_accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_favorites (
    owner_id VARCHAR(64) NOT NULL,
    agent_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (owner_id, agent_name),
    INDEX idx_agent (agent_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS connector_clients (
    client_id CHAR(36) PRIMARY KEY,
    client_name VARCHAR(120) NOT NULL,
    redirect_uris JSON NOT NULL,
    created_at DATETIME(3) NOT NULL,
    last_granted_at DATETIME(3) DEFAULT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS connector_grants (
    id CHAR(36) PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    client_id CHAR(36) NOT NULL,
    may_act TINYINT(1) NOT NULL DEFAULT 0,
    can_act TINYINT(1) NOT NULL DEFAULT 0,
    auto_approve TINYINT(1) NOT NULL DEFAULT 0,
    owner_credential CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(3) NOT NULL,
    expires_at BIGINT UNSIGNED NOT NULL,
    last_used_at DATETIME(3) DEFAULT NULL,
    UNIQUE KEY uk_owner_client (owner_id, client_id),
    CONSTRAINT fk_cg_client FOREIGN KEY (client_id) REFERENCES connector_clients(client_id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS connector_grant_targets (
    grant_id CHAR(36) NOT NULL,
    target_type VARCHAR(16) NOT NULL,
    target_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    PRIMARY KEY (grant_id, target_type, target_name),
    INDEX idx_target (target_type, target_name),
    CONSTRAINT fk_cgt_grant FOREIGN KEY (grant_id) REFERENCES connector_grants(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS connector_tokens (
    token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    grant_id CHAR(36) NOT NULL,
    kind VARCHAR(8) NOT NULL,
    expires_at BIGINT UNSIGNED NOT NULL,
    rotated_at BIGINT UNSIGNED DEFAULT NULL,
    successor_seed CHAR(43) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    INDEX idx_expires (expires_at),
    INDEX idx_grant_kind (grant_id, kind, expires_at),
    CONSTRAINT fk_ct_grant FOREIGN KEY (grant_id) REFERENCES connector_grants(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS connector_actions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    tool VARCHAR(32) NOT NULL,
    target_type VARCHAR(16) NOT NULL,
    target_name VARCHAR(255) NOT NULL,
    summary VARCHAR(200) NOT NULL,
    ip VARCHAR(64) NOT NULL,
    ok TINYINT(1) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    INDEX idx_owner (owner_id, id),
    INDEX idx_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS game_progress (
    owner_id VARCHAR(64) NOT NULL PRIMARY KEY,
    level INT UNSIGNED NOT NULL,
    max_level INT UNSIGNED NOT NULL,
    max_level_at DATETIME NOT NULL,
    levels_completed INT UNSIGNED NOT NULL DEFAULT 0,
    puzzle JSON NOT NULL,
    moves JSON NOT NULL,
    updated_at DATETIME NOT NULL,
    INDEX idx_ranking (max_level, max_level_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS spanish_courses (
    owner_id VARCHAR(64) NOT NULL PRIMARY KEY,
    plan JSON NULL,
    unit INT UNSIGNED NOT NULL,
    step TINYINT UNSIGNED NOT NULL,
    max_unit INT UNSIGNED NOT NULL,
    max_step TINYINT UNSIGNED NOT NULL,
    lesson_id CHAR(36) NULL,
    lessons_completed INT UNSIGNED NOT NULL DEFAULT 0,
    streak_days INT UNSIGNED NOT NULL DEFAULT 0,
    last_study_day CHAR(10) NULL,
    reinforcing TINYINT(1) NOT NULL DEFAULT 0,
    profile JSON NULL,
    student JSON NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS spanish_lessons (
    id CHAR(36) NOT NULL PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'regular',
    unit INT UNSIGNED NOT NULL,
    step TINYINT UNSIGNED NOT NULL,
    content JSON NOT NULL,
    progress JSON NOT NULL,
    status VARCHAR(16) NOT NULL,
    score DECIMAL(4,3) NULL,
    review JSON NULL,
    created_at DATETIME NOT NULL,
    started_at DATETIME NULL,
    completed_at DATETIME NULL,
    INDEX idx_owner_slot (owner_id, unit, step, status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS spanish_vocabulary (
    owner_id VARCHAR(64) NOT NULL,
    lemma VARCHAR(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    display VARCHAR(120) NOT NULL,
    part_of_speech VARCHAR(40) NOT NULL,
    translation VARCHAR(200) NOT NULL,
    example_es TEXT NOT NULL,
    example_pt TEXT NOT NULL,
    note TEXT NOT NULL,
    contrast VARCHAR(24) NOT NULL,
    unit INT UNSIGNED NOT NULL,
    box TINYINT UNSIGNED NOT NULL,
    due_at DATETIME NOT NULL,
    correct_count INT UNSIGNED NOT NULL DEFAULT 0,
    wrong_count INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    PRIMARY KEY (owner_id, lemma),
    INDEX idx_due (owner_id, due_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS spanish_attempts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    lesson_id CHAR(36) NOT NULL,
    exercise_index SMALLINT UNSIGNED NOT NULL,
    skill VARCHAR(32) NOT NULL,
    focus VARCHAR(120) NOT NULL,
    prompt TEXT NOT NULL,
    answer TEXT NOT NULL,
    expected TEXT NOT NULL,
    score DECIMAL(4,3) NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_owner_time (owner_id, created_at),
    INDEX idx_owner_skill (owner_id, skill, focus)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS spanish_errors (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_id VARCHAR(64) NOT NULL,
    lesson_id CHAR(36) NOT NULL,
    exercise_index SMALLINT UNSIGNED NOT NULL,
    attempt_id BIGINT UNSIGNED NULL,
    category VARCHAR(32) NOT NULL,
    focus VARCHAR(120) NOT NULL,
    wrong TEXT NOT NULL,
    correct TEXT NOT NULL,
    explanation TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_owner_time (owner_id, created_at),
    INDEX idx_attempt (owner_id, attempt_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `DROP TABLE IF EXISTS squad_skills`,
  `DROP TABLE IF EXISTS squad_mcps`,
  `DROP TABLE IF EXISTS team_members`,
  `DROP TABLE IF EXISTS teams`,

];

interface HistoryEntry {
  id: string;
  prompt: string;
  targetType: string;
  targetName: string;
  agentName?: string;
  model?: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  costUsd: number;
  durationMs: number;
  source: string;
  output?: string;
  error?: string | null;
  sessionId?: string;
  planMode?: boolean;
  username?: string;
}

function readJsonFile(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function backupFile(path: string): void {
  if (existsSync(path)) {
    renameSync(path, path + ".bak");
  }
}

async function tableIsEmpty(pool: ReturnType<typeof getPool>, table: string): Promise<boolean> {
  const [rows] = await pool.execute(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return (rows as Array<{ cnt: number }>)[0].cnt === 0;
}

async function migrateUsers(pool: ReturnType<typeof getPool>): Promise<void> {
  const filePath = resolve(config.dataPath, "users.json");
  const data = readJsonFile(filePath) as Array<{
    id: string; name: string; email: string; token: string;
    projects?: string[]; agents?: string[];
    createdAt: string;
  }> | null;
  if (!data || !(await tableIsEmpty(pool, "users"))) {
    if (data) backupFile(filePath);
    return;
  }

  for (const u of data) {
    await pool.execute(
      "INSERT INTO users (id, name, email, token, created_at) VALUES (?, ?, ?, ?, ?)",
      [u.id, u.name, u.email, u.token || "", toMySQLDatetime(u.createdAt)],
    );
    for (const p of u.projects ?? []) {
      await pool.execute("INSERT INTO user_projects (user_id, project_name) VALUES (?, ?)", [u.id, p]);
    }
    for (const a of u.agents ?? []) {
      await pool.execute("INSERT INTO user_agents (user_id, agent_name) VALUES (?, ?)", [u.id, a]);
    }
  }
  console.log(`[data-migration] Migrated ${data.length} users`);
  backupFile(filePath);
}

async function migrateRunConfigs(pool: ReturnType<typeof getPool>): Promise<void> {
  const filePath = resolve(config.dataPath, "run-configs.json");
  const data = readJsonFile(filePath) as Array<{
    id: string; name: string; command: string; workingDirectory: string;
    envVars: Record<string, string>; projectName: string;
    proxyDomain?: string; proxyPort?: number;
  }> | null;
  if (!data || !(await tableIsEmpty(pool, "run_configs"))) {
    if (data) backupFile(filePath);
    return;
  }

  for (const c of data) {
    await pool.execute(
      "INSERT INTO run_configs (id, name, command, working_directory, env_vars, project_name, proxy_domain, proxy_port) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [c.id, c.name, c.command, c.workingDirectory, JSON.stringify(c.envVars || {}), c.projectName, c.proxyDomain ?? null, c.proxyPort ?? null],
    );
  }
  console.log(`[data-migration] Migrated ${data.length} run configs`);
  backupFile(filePath);
}

async function migrateQueue(pool: ReturnType<typeof getPool>): Promise<void> {
  const filePath = resolve(config.dataPath, "queue.json");
  const data = readJsonFile(filePath) as { nextSeqId?: number; items?: Array<{
    id: string; seqId: number; targetType: string; targetName: string;
    prompt: string; source: string; cwd: string; resumeSessionId?: string;
    model?: string; planMode?: boolean; agentName?: string; username?: string;
    enqueuedAt: string; telegramChatId?: number;
  }> } | null;
  if (!data || !(await tableIsEmpty(pool, "queue_items"))) {
    if (data) backupFile(filePath);
    return;
  }

  const items = data.items ?? [];
  let maxSeqId = 0;
  for (const item of items) {
    await pool.execute(
      `INSERT INTO queue_items (seq_id, id, target_type, target_name, prompt, source, cwd, resume_session_id, model, plan_mode, agent_name, username, enqueued_at, telegram_chat_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [item.seqId, item.id, item.targetType, item.targetName, item.prompt, item.source, item.cwd,
       item.resumeSessionId ?? null, item.model ?? null, item.planMode ? 1 : 0,
       item.agentName ?? null, item.username ?? null,
       toMySQLDatetime(item.enqueuedAt), item.telegramChatId ?? null],
    );
    if (item.seqId > maxSeqId) maxSeqId = item.seqId;
  }

  const nextSeqId = Math.max(maxSeqId + 1, data.nextSeqId ?? 1);
  await pool.execute(`ALTER TABLE queue_items AUTO_INCREMENT = ${nextSeqId}`);

  console.log(`[data-migration] Migrated ${items.length} queue items (AUTO_INCREMENT=${nextSeqId})`);
  backupFile(filePath);
}

async function migrateSessionNames(pool: ReturnType<typeof getPool>): Promise<void> {
  const filePath = resolve(config.dataPath, "session-names.json");
  const data = readJsonFile(filePath) as {
    nextNumber?: number;
    userCounters?: Record<string, number>;
    names?: Record<string, string>;
  } | null;
  if (!data || !(await tableIsEmpty(pool, "session_names"))) {
    if (data) backupFile(filePath);
    return;
  }

  let nameCount = 0;
  for (const [sessionId, name] of Object.entries(data.names ?? {})) {
    await pool.execute("INSERT INTO session_names (session_id, name) VALUES (?, ?)", [sessionId, name]);
    nameCount++;
  }

  for (const [label, counter] of Object.entries(data.userCounters ?? {})) {
    await pool.execute("INSERT INTO session_name_counters (label, counter) VALUES (?, ?)", [label, counter]);
  }

  console.log(`[data-migration] Migrated ${nameCount} session names`);
  backupFile(filePath);
}

async function migrateSchedules(pool: ReturnType<typeof getPool>): Promise<void> {
  const filePath = resolve(config.dataPath, "schedules.json");
  const data = readJsonFile(filePath) as Array<{
    id: string; agent: string; cron: string; cronHuman: string;
    task: string; scriptPath: string; createdAt: string;
  }> | null;
  if (!data || !(await tableIsEmpty(pool, "schedules"))) {
    if (data) backupFile(filePath);
    return;
  }

  for (const s of data) {
    await pool.execute(
      "INSERT INTO schedules (id, agent, cron, cron_human, task, prompt, script_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [s.id, s.agent, s.cron, s.cronHuman, s.task, s.task, s.scriptPath, toMySQLDatetime(s.createdAt)],
    );
  }
  console.log(`[data-migration] Migrated ${data.length} schedules`);
  backupFile(filePath);
}

async function migrateHistory(pool: ReturnType<typeof getPool>): Promise<void> {
  if (!(await tableIsEmpty(pool, "execution_history"))) return;

  const allEntries: HistoryEntry[] = [];

  const oldHistoryPath = resolve(config.dataPath, "history.jsonl");
  if (existsSync(oldHistoryPath)) {
    const content = readFileSync(oldHistoryPath, "utf-8");
    for (const line of content.trimEnd().split("\n").filter(Boolean)) {
      try { allEntries.push(JSON.parse(line)); } catch { }
    }
    backupFile(oldHistoryPath);
  }

  const historyDir = resolve(config.dataPath, "history");
  if (existsSync(historyDir)) {
    const files = readdirSync(historyDir).filter((f) => f.endsWith(".jsonl"));
    for (const file of files) {
      const filePath = resolve(historyDir, file);
      const content = readFileSync(filePath, "utf-8");
      for (const line of content.trimEnd().split("\n").filter(Boolean)) {
        try { allEntries.push(JSON.parse(line)); } catch { }
      }
      backupFile(filePath);
    }
  }

  if (allEntries.length === 0) return;

  const seen = new Set<string>();
  const unique = allEntries.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });

  const BATCH_SIZE = 100;
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const batch = unique.slice(i, i + BATCH_SIZE);
    const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
    const values: (string | number | null)[] = [];
    for (const e of batch) {
      values.push(
        e.id, e.prompt, e.targetType, e.targetName,
        e.agentName ?? null, e.status, toMySQLDatetime(e.startedAt), e.completedAt ? toMySQLDatetime(e.completedAt) : null,
        e.costUsd ?? 0, e.durationMs ?? 0, e.source ?? "telegram",
        e.output ?? null, e.error ?? null, e.sessionId ?? null,
        e.planMode ? 1 : 0, e.username ?? null,
      );
    }
    await pool.execute(
      `INSERT INTO execution_history (id, prompt, target_type, target_name, agent_name, status, started_at, completed_at, cost_usd, duration_ms, source, output, error, session_id, plan_mode, username) VALUES ${placeholders}`,
      values,
    );
  }
  console.log(`[data-migration] Migrated ${unique.length} history entries`);
}

async function migrateSecrets(pool: ReturnType<typeof getPool>): Promise<void> {
  if (!(await tableIsEmpty(pool, "agent_secrets"))) return;
  if (!existsSync(config.agentsPath)) return;

  let secretCount = 0;
  let fileDescCount = 0;

  for (const dir of readdirSync(config.agentsPath, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const agentName = dir.name;

    const secretsFile = resolve(config.agentsPath, agentName, "secrets.json");
    if (existsSync(secretsFile)) {
      try {
        const raw = JSON.parse(readFileSync(secretsFile, "utf-8"));
        const secrets: Array<{ id: string; name: string; value: string; description: string }> =
          Array.isArray(raw) ? raw : (raw.secrets ?? []);

        for (const s of secrets) {
          await pool.execute(
            "INSERT INTO agent_secrets (id, agent_name, name, value, description) VALUES (?, ?, ?, ?, ?)",
            [s.id, agentName, s.name, s.value, s.description || ""],
          );
          secretCount++;
        }
        backupFile(secretsFile);
      } catch { }
    }

    const fileDescPath = resolve(config.agentsPath, agentName, "secrets", "file-descriptions.json");
    if (existsSync(fileDescPath)) {
      try {
        const descriptions: Record<string, string> = JSON.parse(readFileSync(fileDescPath, "utf-8"));
        for (const [filename, description] of Object.entries(descriptions)) {
          await pool.execute(
            "INSERT INTO agent_secret_file_descriptions (agent_name, filename, description) VALUES (?, ?, ?)",
            [agentName, filename, description],
          );
          fileDescCount++;
        }
        backupFile(fileDescPath);
      } catch { }
    }
  }

  if (secretCount > 0 || fileDescCount > 0) {
    console.log(`[data-migration] Migrated ${secretCount} secrets, ${fileDescCount} file descriptions`);
  }
}

async function migrateLastSessions(): Promise<void> {
  const filePath = resolve(config.dataPath, "last-sessions.json");
  if (existsSync(filePath)) {
    backupFile(filePath);
    console.log("[data-migration] Backed up last-sessions.json (data derived from execution_history)");
  }
}

async function migrateMetrics(): Promise<void> {
  const filePath = resolve(config.dataPath, "metrics.json");
  if (existsSync(filePath)) {
    backupFile(filePath);
    console.log("[data-migration] Backed up metrics.json (data derived from execution_history)");
  }
}

const USER_FK_TABLES = ["users", "user_projects", "user_agents", "user_project_tabs"];

/** O tracker foi removido do produto: apaga suas tabelas (inclusive as de versões antigas) e a permissão por usuário. */
async function dropTrackerTables(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.query(
    "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME LIKE ? OR TABLE_NAME = 'user_tracker_projects')",
    ["tracker\\_%"],
  );
  const tables = (rows as Array<{ name: string }>).map((r) => r.name);
  if (tables.length === 0) return;
  const conn = await pool.getConnection();
  try {
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of tables) {
      await conn.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
    console.log(`[data-migration] Tabelas do tracker removidas: ${tables.join(", ")}`);
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1").catch(() => {});
    conn.release();
  }
}

/**
 * A pasta de uploads do tracker também guardava as evidências E2E do pipeline: elas vão para a pasta própria do
 * pipeline e o resto (anexos de comentários e testes do tracker) é apagado junto com a funcionalidade.
 */
function relocateTrackerUploads(): void {
  const legacyDir = resolve(config.dataPath, "tracker-uploads");
  if (!existsSync(legacyDir)) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  let moved = 0;
  for (const name of readdirSync(legacyDir)) {
    const source = resolve(legacyDir, name);
    if (name.startsWith(EVIDENCE_FILE_PREFIX) && !existsSync(resolve(EVIDENCE_DIR, name))) {
      renameSync(source, resolve(EVIDENCE_DIR, name));
      moved += 1;
    }
  }
  rmSync(legacyDir, { recursive: true, force: true });
  console.log(`[data-migration] Uploads do tracker removidos (${moved} evidência(s) do pipeline preservada(s))`);
}

async function ensureUnicodeCollation(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.query(
    "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND TABLE_COLLATION <> 'utf8mb4_unicode_ci'",
    [USER_FK_TABLES],
  );
  const tables = (rows as Array<{ name: string }>).map((r) => r.name);
  if (tables.length === 0) return;

  const conn = await pool.getConnection();
  try {
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of tables) {
      await conn.query(`ALTER TABLE \`${table}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    }
    console.log(`[data-migration] Converted to utf8mb4_unicode_ci: ${tables.join(", ")}`);
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1").catch(() => {});
    conn.release();
  }
}

export async function runDataMigrations(): Promise<void> {
  const pool = getPool();

  relocateTrackerUploads();
  await dropTrackerTables(pool);
  await ensureUnicodeCollation(pool);
  await generalizeDriveFolders(pool);

  for (const sql of TABLE_DEFINITIONS) {
    await pool.execute(sql);
  }

  await migrateUsers(pool);
  await migrateRunConfigs(pool);
  await migrateQueue(pool);
  await migrateSessionNames(pool);
  await migrateSchedules(pool);
  await migrateHistory(pool);
  await migrateSecrets(pool);
  await migrateLastSessions();
  await migrateMetrics();
  await ensureQueueColumns(pool);
  await ensureExecutionHistoryColumns(pool);
  await ensureScheduleColumns(pool);
  await ensureDriveFolderColumns(pool);
  await ensureRunConfigColumns(pool);
  await dropGameUndoColumn(pool);
  await ensureSpanishColumns(pool);
  await backfillErrors();

  console.log("[data-migration] All data migrations completed");
}

async function tableExists(pool: ReturnType<typeof getPool>, table: string): Promise<boolean> {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
    [table],
  );
  return (rows as Array<{ cnt: number }>)[0].cnt > 0;
}

// Pastas do Drive deixaram de ser só de agentes: agent_drive_folders vira drive_folders (agente ou projeto).
async function generalizeDriveFolders(pool: ReturnType<typeof getPool>): Promise<void> {
  if (!(await tableExists(pool, "agent_drive_folders")) || (await tableExists(pool, "drive_folders"))) return;
  await pool.execute("RENAME TABLE agent_drive_folders TO drive_folders");
  await pool.execute(
    `ALTER TABLE drive_folders
       CHANGE agent_name target_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
       ADD COLUMN target_type VARCHAR(16) NOT NULL DEFAULT 'agent' AFTER id,
       DROP INDEX uk_agent_folder,
       DROP INDEX uk_agent_local,
       ADD UNIQUE KEY uk_target_folder (target_type, target_name, folder_id),
       ADD UNIQUE KEY uk_target_local (target_type, target_name, local_name)`,
  );
  console.log("[data-migration] Renamed agent_drive_folders to drive_folders");
}

async function ensureDriveFolderColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drive_folders' AND COLUMN_NAME = 'access'",
  );
  if ((rows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE drive_folders ADD COLUMN access VARCHAR(8) NOT NULL DEFAULT 'read' AFTER local_name");
  }
}

async function dropGameUndoColumn(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'game_progress' AND COLUMN_NAME = 'undos_used'",
  );
  if ((rows as Array<{ cnt: number }>)[0].cnt > 0) {
    await pool.execute("ALTER TABLE game_progress DROP COLUMN undos_used");
  }
}

const SPANISH_COLUMNS: [table: string, column: string, definition: string][] = [
  ["spanish_courses", "reinforcing", "TINYINT(1) NOT NULL DEFAULT 0 AFTER last_study_day"],
  ["spanish_courses", "profile", "JSON NULL AFTER reinforcing"],
  ["spanish_courses", "student", "JSON NULL AFTER profile"],
  ["spanish_lessons", "kind", "VARCHAR(16) NOT NULL DEFAULT 'regular' AFTER owner_id"],
  ["spanish_lessons", "review", "JSON NULL AFTER score"],
];

async function ensureSpanishColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  for (const [table, column, definition] of SPANISH_COLUMNS) {
    const [rows] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
      [table, column],
    );
    if ((rows as Array<{ cnt: number }>)[0].cnt === 0) {
      await pool.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
}

async function ensureRunConfigColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'run_configs' AND COLUMN_NAME = 'agent_name'",
  );
  if ((rows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE run_configs ADD COLUMN agent_name VARCHAR(255) NOT NULL DEFAULT '' AFTER project_name");
  }
}

async function ensureScheduleColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schedules' AND COLUMN_NAME = 'prompt'",
  );
  if ((rows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE schedules ADD COLUMN prompt TEXT DEFAULT NULL AFTER task");
  }

  const [creatorRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schedules' AND COLUMN_NAME = 'created_by'",
  );
  if ((creatorRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE schedules ADD COLUMN created_by VARCHAR(8) DEFAULT NULL AFTER prompt, ADD COLUMN created_by_user_id CHAR(36) DEFAULT NULL AFTER created_by");
  }
}

async function ensureQueueColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  const [isolationRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'skip_isolation_instruction'",
  );
  if ((isolationRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN skip_isolation_instruction TINYINT(1) NOT NULL DEFAULT 0");
  }

  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'skip_system_prompt'",
  );
  if ((rows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN skip_system_prompt TINYINT(1) NOT NULL DEFAULT 0");
  }

  const [effortRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'effort'",
  );
  if ((effortRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN effort VARCHAR(20) DEFAULT NULL");
  }

  const [effortAutoRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'effort_auto'",
  );
  if ((effortAutoRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN effort_auto TINYINT(1) NOT NULL DEFAULT 0 AFTER effort");
  }

  const [modeRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'permission_mode'",
  );
  if ((modeRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN permission_mode VARCHAR(20) DEFAULT NULL AFTER plan_mode");
  }
  const [imageRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'images'",
  );
  if ((imageRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN images TEXT DEFAULT NULL");
  }
  const [userIdRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'queue_items' AND COLUMN_NAME = 'user_id'",
  );
  if ((userIdRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE queue_items ADD COLUMN user_id CHAR(36) DEFAULT NULL AFTER username");
  }
}

async function ensureExecutionHistoryColumns(pool: ReturnType<typeof getPool>): Promise<void> {
  const [tokenRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'execution_history' AND COLUMN_NAME = 'total_tokens'",
  );
  if ((tokenRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE execution_history ADD COLUMN total_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER cost_usd");
  }

  const [modelRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'execution_history' AND COLUMN_NAME = 'model'",
  );
  if ((modelRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE execution_history ADD COLUMN model VARCHAR(100) DEFAULT NULL AFTER agent_name");
  }

  const [runtimeRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'execution_history' AND COLUMN_NAME = 'runtime'",
  );
  if ((runtimeRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE execution_history ADD COLUMN runtime VARCHAR(16) DEFAULT NULL AFTER model");
  }

  const [effortRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'execution_history' AND COLUMN_NAME = 'effort'",
  );
  if ((effortRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE execution_history ADD COLUMN effort VARCHAR(20) DEFAULT NULL, ADD COLUMN effort_auto TINYINT(1) NOT NULL DEFAULT 0");
  }

  const [userIdRows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'execution_history' AND COLUMN_NAME = 'user_id'",
  );
  if ((userIdRows as Array<{ cnt: number }>)[0].cnt === 0) {
    await pool.execute("ALTER TABLE execution_history ADD COLUMN user_id CHAR(36) DEFAULT NULL AFTER username, ADD INDEX idx_user_started (user_id, started_at)");
  }
  await pool.execute(
    `UPDATE execution_history
     SET runtime = CASE
       WHEN LOWER(COALESCE(model, '')) LIKE 'gpt-%'
         OR LOWER(COALESCE(model, '')) LIKE 'chatgpt-%'
         OR LOWER(COALESCE(model, '')) LIKE 'codex-%'
         OR LOWER(COALESCE(model, '')) REGEXP '^o[0-9]'
       THEN 'codex' ELSE 'claude' END
     WHERE runtime IS NULL OR runtime NOT IN ('claude', 'codex')`,
  );
}
