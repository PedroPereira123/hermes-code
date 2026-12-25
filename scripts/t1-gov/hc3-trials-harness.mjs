#!/usr/bin/env node
// HC3-E1..E10 (ADR-HC-003): ensaios de persistência em bancos sintéticos e descartáveis.
//
//   node scripts/t1-gov/hc3-trials-harness.mjs [--dry-run]
//   node scripts/t1-gov/hc3-trials-harness.mjs --run --work-dir <tmp> --repo-dir <hermes-code>
//
// Sem --run, nada é executado nem gravado. --run exige autorização expressa de Pedro (Etapa 0 da T2).
// Alcance: SIMULAÇÃO DE REFERÊNCIA em node:sqlite puro. O T3 real não é iniciado. A integração contra o código
// fixado em EXPECTED_SHA é etapa à parte (docs/evidence/t1-gov/hc3-persistence-trials-plan.md), e PASS aqui não a substitui.
// Saída: 0 tudo passou (ou dry-run íntegro); 1 algum FAIL; 2 uso recusado; 3 algum BLOCKED, sem FAIL.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const EXPECTED_SHA = 'b7bcf3bfe49a65ffe81bc584407fe367c1a036b2'
const EXPECTED_HEAD = {id: 181, name: 'RefreshEscapeSearchText'}
const HERE = fileURLToPath(import.meta.url)
const HARNESS_REPO = path.resolve(path.dirname(HERE), '../..')
const T3_FILE = 'statev2.sqlite', HERMES_FILE = 'hermes.sqlite', LOCK_FILE = 'hermes-owner.sqlite'
const APPLICATION_ID = 0x48524d53 // "HRMS"
const PERSISTENCE = 'apps/server/src/persistence'

class BlockedError extends Error {}
class UsageError extends Error {}
class HermesError extends Error {
  constructor(code, message = code) { super(message); this.code = code }
}

// ---------------------------------------------------------------- esquema de referência

const HERMES_MIGRATIONS = [
  {id: 1, name: 'core', sql: `
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, deleted_at TEXT) STRICT;
    CREATE TABLE nodes (
      project_id TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL,
      execution TEXT NOT NULL DEFAULT 'not_started', approval TEXT NOT NULL DEFAULT 'not_requested',
      PRIMARY KEY (project_id, id), FOREIGN KEY (project_id, parent_id) REFERENCES nodes(project_id, id)
    ) STRICT;
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), type TEXT NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE idempotency (
      project_id TEXT NOT NULL, subject TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL,
      content_hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (project_id, subject, operation, key)
    ) STRICT;`},
  {id: 2, name: 'links_and_evidence', sql: `
    CREATE TABLE links (
      project_id TEXT NOT NULL, id TEXT NOT NULL, node_id TEXT NOT NULL,
      environment_id TEXT NOT NULL, external_id TEXT NOT NULL, provenance TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'orphan', 'unavailable')),
      last_known TEXT NOT NULL CHECK (last_known IN ('active', 'orphan')),
      PRIMARY KEY (project_id, id), FOREIGN KEY (project_id, node_id) REFERENCES nodes(project_id, id)
    ) STRICT;
    CREATE TABLE evidence (
      project_id TEXT NOT NULL, stream TEXT NOT NULL, sequence INTEGER NOT NULL, node_id TEXT NOT NULL,
      content_hash TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('candidate', 'submitted')),
      PRIMARY KEY (project_id, stream, sequence), FOREIGN KEY (project_id, node_id) REFERENCES nodes(project_id, id)
    ) STRICT;
    CREATE TABLE cursors (project_id TEXT NOT NULL, stream TEXT NOT NULL, last_sequence INTEGER NOT NULL, PRIMARY KEY (project_id, stream)) STRICT;`},
]
const FUTURE_MIGRATION = {id: 3, name: 'synthetic_next', sql: 'CREATE TABLE synthetic_next (id TEXT PRIMARY KEY) STRICT;'}
const BROKEN_MIGRATION = {...FUTURE_MIGRATION, sql: FUTURE_MIGRATION.sql + ' INSERT INTO table_that_does_not_exist VALUES (1);'}

const CONTROL_SQL = 'CREATE TABLE IF NOT EXISTS hermes_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT;'
const T3_SCHEMA = `
  CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, name TEXT NOT NULL);
  CREATE TABLE synthetic_projects (id TEXT PRIMARY KEY);
  CREATE TABLE synthetic_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES synthetic_projects(id));`

// Todas as instruções ficam aqui para o --dry-run compilar cada uma sem executar ensaio.
const H = {
  controlRows: 'SELECT id, name, checksum FROM hermes_migrations ORDER BY id',
  controlAdd: 'INSERT INTO hermes_migrations (id, name, checksum) VALUES (?, ?, ?)',
  metaGet: 'SELECT value FROM meta WHERE key = ?',
  metaSet: 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  projectAdd: 'INSERT INTO projects (id, title) VALUES (?, ?)',
  projectGet: 'SELECT id, title, revision FROM projects WHERE id = ? AND deleted_at IS NULL',
  projectSet: 'UPDATE projects SET title = ?, revision = revision + 1 WHERE id = ?',
  nodeAdd: 'INSERT INTO nodes (project_id, id, parent_id, title) VALUES (?, ?, ?, ?)',
  nodeStates: 'SELECT id, execution, approval FROM nodes WHERE project_id = ? ORDER BY id',
  eventAdd: 'INSERT INTO events (project_id, type, payload) VALUES (?, ?, ?)',
  idemGet: 'SELECT content_hash, result FROM idempotency WHERE project_id = ? AND subject = ? AND operation = ? AND key = ?',
  idemKeys: 'SELECT project_id, subject, operation, key FROM idempotency ORDER BY project_id, subject, operation, key',
  idemAdd: 'INSERT INTO idempotency (project_id, subject, operation, key, content_hash, result) VALUES (?, ?, ?, ?, ?, ?)',
  linkAdd: "INSERT INTO links (project_id, id, node_id, environment_id, external_id, provenance, status, last_known) VALUES (?, ?, ?, ?, ?, ?, 'active', 'active')",
  linkAll: 'SELECT project_id, id, external_id, provenance, status, last_known FROM links ORDER BY project_id, id',
  linkSet: 'UPDATE links SET status = ?, last_known = ? WHERE project_id = ? AND id = ?',
  evidenceAdd: "INSERT INTO evidence (project_id, stream, sequence, node_id, content_hash, kind) VALUES (?, ?, ?, ?, ?, 'candidate') ON CONFLICT DO NOTHING",
  evidenceGet: 'SELECT content_hash FROM evidence WHERE project_id = ? AND stream = ? AND sequence = ?',
  evidenceAll: 'SELECT sequence, kind FROM evidence WHERE project_id = ? AND stream = ? ORDER BY sequence',
  cursorGet: 'SELECT last_sequence FROM cursors WHERE project_id = ? AND stream = ?',
  cursorSet: 'INSERT INTO cursors (project_id, stream, last_sequence) VALUES (?, ?, ?) ON CONFLICT (project_id, stream) DO UPDATE SET last_sequence = excluded.last_sequence',
}
const T = {
  migrationAdd: "INSERT INTO effect_sql_migrations (migration_id, created_at, name) VALUES (?, '2026-01-01T00:00:00.000Z', ?)",
  migrationRows: 'SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id',
  projectAdd: 'INSERT INTO synthetic_projects (id) VALUES (?)',
  threadAdd: 'INSERT INTO synthetic_threads (id, project_id) VALUES (?, ?)',
  threadGet: 'SELECT 1 AS found FROM synthetic_threads WHERE id = ?',
  threadDelete: 'DELETE FROM synthetic_threads WHERE id = ?',
}

// ---------------------------------------------------------------- utilitários

const sha256 = data => createHash('sha256').update(data).digest('hex')
const fileHash = file => sha256(fs.readFileSync(file))
const plain = rows => rows.map(row => ({...row}))
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
    : JSON.stringify(value)
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]
const round = n => Math.round(n * 1000) / 1000
// Nome e hash de cada arquivo: prova de que nada foi escrito, inclusive -wal e -shm.
const snapshotDir = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fileHash(path.join(dir, name))]))

let DatabaseSync
function withDb(file, use, options = {}) {
  const db = new DatabaseSync(file, options)
  try { return use(db) } finally { db.close() }
}
function transaction(db, use) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = use()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
const integrity = db => db.prepare('PRAGMA integrity_check').get().integrity_check
const tables = db => plain(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).map(r => r.name)
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
const contentTables = db => tables(db).filter(name => name !== 'hermes_migrations')
const counts = db => Object.fromEntries(contentTables(db).map(name => [name, count(db, name)]))
const dump = db => Object.fromEntries(contentTables(db).map(name => [name, plain(db.prepare(`SELECT * FROM ${name}`).all()).map(canonical).sort()]))
function expectCode(code, use) {
  try { use() } catch (error) {
    assert.equal(error.code, code, `esperado ${code}, veio ${error.code ?? error.message}`)
    return
  }
  assert.fail(`esperado ${code}, mas a operação foi aceita`)
}

// ---------------------------------------------------------------- repositório Hermes de referência

const checksum = migration => sha256(migration.sql)

function checkHistory(rows, migrations) {
  const known = new Map(migrations.map(m => [m.id, m]))
  const head = migrations.at(-1).id
  if (rows.some(row => row.id > head)) throw new HermesError('HERMES_VERSION_NEWER')
  for (const [index, row] of rows.entries()) {
    const expected = known.get(row.id)
    if (row.id !== index + 1 || expected?.name !== row.name || checksum(expected) !== row.checksum) throw new HermesError('HERMES_HISTORY_MISMATCH')
  }
}

function migrate(db, migrations) {
  const hasControl = tables(db).includes('hermes_migrations')
  const applied = hasControl ? plain(db.prepare(H.controlRows).all()) : []
  checkHistory(applied, migrations)
  if (!hasControl) transaction(db, () => db.exec(CONTROL_SQL + `PRAGMA application_id = ${APPLICATION_ID};`))
  for (const migration of migrations.filter(m => m.id > applied.length)) {
    transaction(db, () => {
      db.exec(migration.sql)
      db.prepare(H.controlAdd).run(migration.id, migration.name, checksum(migration))
      db.exec(`PRAGMA user_version = ${migration.id}`)
      if (migration.id === 1) db.prepare(H.metaSet).run('lineage', randomUUID())
    })
  }
}

// Lê a versão pelo cabeçalho do arquivo, sem abrir o SQLite: até a abertura somente leitura pode criar -wal e -shm.
function headerVersion(file) {
  const header = Buffer.alloc(100), fd = fs.openSync(file, 'r')
  try {
    if (fs.readSync(fd, header, 0, 100, 0) < 100 || header.toString('latin1', 0, 15) !== 'SQLite format 3') throw new HermesError('HERMES_NOT_A_DATABASE')
  } finally { fs.closeSync(fd) }
  return {userVersion: header.readUInt32BE(60), applicationId: header.readUInt32BE(68)}
}

function acquireWriter(dir) {
  const lock = new DatabaseSync(path.join(dir, LOCK_FILE))
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;')
  } catch {
    lock.close()
    throw new HermesError('HERMES_WRITER_BUSY')
  }
  return () => { lock.exec('ROLLBACK'); lock.close() }
}

function openHermes(dir, migrations = HERMES_MIGRATIONS) {
  const file = path.join(dir, HERMES_FILE)
  if (fs.existsSync(file)) {
    const {userVersion, applicationId} = headerVersion(file)
    if (applicationId !== APPLICATION_ID) throw new HermesError('HERMES_NOT_A_DATABASE')
    if (userVersion > migrations.at(-1).id) throw new HermesError('HERMES_VERSION_NEWER')
  }
  const release = acquireWriter(dir)
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    migrate(db, migrations)
  } catch (error) {
    db?.close()
    release()
    throw error
  }
  return {db, file, close: () => { db.close(); release() }}
}

// A falha do Hermes vira estado explícito; não se propaga para quem hospeda.
function startHermes(dir, migrations) {
  try { return {available: true, ...openHermes(dir, migrations)} } catch (error) { return {available: false, reason: error.code ?? 'HERMES_MIGRATION_FAILED'} }
}
function withHermes(dir, use, migrations) {
  const hermes = openHermes(dir, migrations)
  try { return use(hermes.db, hermes.file) } finally { hermes.close() }
}

const lineageOf = db => db.prepare(H.metaGet).get('lineage').value

function renameProject(db, command) {
  return transaction(db, () => {
    const {projectId, subject, key, title, expectedRevision, lineage} = command
    if (lineage !== lineageOf(db)) throw new HermesError('STALE_LINEAGE')
    const project = db.prepare(H.projectGet).get(projectId)
    if (!project) throw new HermesError('PROJECT_NOT_FOUND')
    const hash = sha256(canonical({title, expectedRevision})), scope = [projectId, subject, 'project.rename', key]
    const previous = db.prepare(H.idemGet).get(...scope)
    if (previous) {
      if (previous.content_hash !== hash) throw new HermesError('IDEMPOTENCY_CONFLICT')
      return {...JSON.parse(previous.result), replayed: true}
    }
    if (project.revision !== expectedRevision) throw new HermesError('REVISION_CONFLICT')
    db.prepare(H.projectSet).run(title, projectId)
    db.prepare(H.eventAdd).run(projectId, 'project.renamed', canonical({title}))
    const result = {revision: expectedRevision + 1}
    db.prepare(H.idemAdd).run(...scope, hash, JSON.stringify(result))
    return {...result, replayed: false}
  })
}

function seedHermes(db) {
  transaction(db, () => {
    db.prepare(H.projectAdd).run('hp-1', 'Projeto sintético')
    db.prepare(H.nodeAdd).run('hp-1', 'hn-1', null, 'Grupo sintético')
    db.prepare(H.nodeAdd).run('hp-1', 'hn-2', 'hn-1', 'Atividade sintética')
  })
}
const addLink = (db, id, threadId) => db.prepare(H.linkAdd).run('hp-1', id, 'hn-2', 'env-synthetic', threadId, 't3.thread')

// Órfão = a fonte respondeu e o item não existe. Indisponível = a fonte não pôde ser consultada; o último estado conhecido fica.
function reconcile(db, exists) {
  let changed = 0
  for (const link of plain(db.prepare(H.linkAll).all())) {
    let status, lastKnown
    try { status = lastKnown = exists(link.external_id) ? 'active' : 'orphan' } catch { status = 'unavailable'; lastKnown = link.last_known }
    if (status === link.status && lastKnown === link.last_known) continue
    transaction(db, () => {
      db.prepare(H.linkSet).run(status, lastKnown, link.project_id, link.id)
      db.prepare(H.eventAdd).run(link.project_id, 'link.status', canonical({link: link.id, from: link.status, to: status}))
    })
    changed++
  }
  return {changed, links: plain(db.prepare(H.linkAll).all())}
}

function ingest(db, events, stream = 'synthetic-runs') {
  let inserted = 0
  for (const event of events) {
    transaction(db, () => {
      const hash = sha256(canonical(event.payload))
      const added = Number(db.prepare(H.evidenceAdd).run('hp-1', stream, event.sequence, 'hn-2', hash).changes)
      if (added) db.prepare(H.eventAdd).run('hp-1', 'evidence.candidate', canonical({stream, sequence: event.sequence}))
      else if (db.prepare(H.evidenceGet).get('hp-1', stream, event.sequence).content_hash !== hash) throw new HermesError('EVENT_CONTENT_CONFLICT')
      inserted += added
      // O cursor só avança pelo prefixo contíguo: evento adiantado fica guardado, lacuna fica visível.
      let cursor = cursorOf(db, stream)
      while (db.prepare(H.evidenceGet).get('hp-1', stream, cursor + 1)) cursor++
      db.prepare(H.cursorSet).run('hp-1', stream, cursor)
    })
  }
  return inserted
}
const cursorOf = (db, stream = 'synthetic-runs') => db.prepare(H.cursorGet).get('hp-1', stream)?.last_sequence ?? 0

function backupHermes(db, target) {
  db.prepare('VACUUM INTO ?').run(target)
  return withDb(target, copy => ({sha256: fileHash(target), version: copy.prepare('PRAGMA user_version').get().user_version, counts: counts(copy)}), {readOnly: true})
}
function verifyBackup(file, manifest, migrations = HERMES_MIGRATIONS) {
  if (fileHash(file) !== manifest.sha256) throw new HermesError('BACKUP_HASH_MISMATCH')
  const {userVersion, applicationId} = headerVersion(file)
  if (applicationId !== APPLICATION_ID) throw new HermesError('HERMES_NOT_A_DATABASE')
  if (userVersion > migrations.at(-1).id) throw new HermesError('HERMES_VERSION_NEWER')
  withDb(file, db => {
    if (integrity(db) !== 'ok') throw new HermesError('BACKUP_CORRUPT')
    checkHistory(plain(db.prepare(H.controlRows).all()), migrations)
    assert.deepEqual(counts(db), manifest.counts, 'contagens do backup')
  }, {readOnly: true})
}
// Exige o banco parado (trava de escritor), guarda o estado anterior e abre linhagem nova.
function restoreHermes(dir, backup, manifest) {
  const file = path.join(dir, HERMES_FILE), release = acquireWriter(dir)
  try {
    verifyBackup(backup, manifest)
    const wal = file + '-wal'
    if (fs.existsSync(wal) && fs.statSync(wal).size > 0) throw new HermesError('HERMES_NOT_STOPPED')
    const previous = file + '.before-restore', incoming = file + '.incoming'
    fs.copyFileSync(file, previous, fs.constants.COPYFILE_EXCL)
    fs.copyFileSync(backup, incoming, fs.constants.COPYFILE_EXCL)
    withDb(incoming, db => db.prepare(H.metaSet).run('lineage', randomUUID()))
    fs.renameSync(incoming, file)
    return previous
  } finally { release() }
}

// ---------------------------------------------------------------- T3 sintético

function createT3(dir, manifest) {
  fs.mkdirSync(dir, {recursive: true})
  const file = path.join(dir, T3_FILE)
  withDb(file, db => {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec(T3_SCHEMA)
    transaction(db, () => {
      for (const {id, name} of manifest) db.prepare(T.migrationAdd).run(id, name)
      db.prepare(T.projectAdd).run('t3-project')
      for (const id of ['thread-1', 'thread-2']) db.prepare(T.threadAdd).run(id, 't3-project')
    })
  })
  return file
}
// Aproxima checkMigrationHistory: head e nomes conhecidos por este build. Não é o código do T3.
function openT3(file, manifest) {
  return withDb(file, db => {
    const rows = plain(db.prepare(T.migrationRows).all())
    assert.deepEqual(rows, manifest, 'histórico de migrações do T3')
    assert.equal(integrity(db), 'ok')
    return rows.at(-1).id
  })
}
const threadLookup = file => id => {
  if (!fs.existsSync(file)) throw Error('fonte indisponível')
  return withDb(file, db => Boolean(db.prepare(T.threadGet).get(id)), {readOnly: true})
}

// ---------------------------------------------------------------- ensaios

const TRIALS = [
  {id: 'HC3-E1', origin: 'E1', title: 'migrador e inicialização', run({dir, manifest}) {
    const t3 = createT3(dir, manifest), before = fileHash(t3)
    const applied = withHermes(dir, db => {
      assert.ok(!tables(db).includes('effect_sql_migrations'), 'o Hermes não usa a tabela de controle do T3')
      return plain(db.prepare(H.controlRows).all()).map(r => r.id)
    })
    assert.deepEqual(applied, HERMES_MIGRATIONS.map(m => m.id))
    assert.equal(fileHash(t3), before, 'statev2.sqlite inalterado')
    withDb(t3, db => assert.ok(!tables(db).some(name => name.startsWith('hermes')), 'nenhuma tabela Hermes no T3'))
    return {hermesMigrations: applied.length, t3Head: openT3(t3, manifest)}
  }},
  {id: 'HC3-E2', origin: 'E2, E-P01', title: 'falha injetada em migração', run({dir, manifest}) {
    const t3 = createT3(dir, manifest), before = fileHash(t3)
    withHermes(dir, seedHermes)
    const content = withHermes(dir, dump)
    const failed = startHermes(dir, [...HERMES_MIGRATIONS, BROKEN_MIGRATION])
    if (failed.available) failed.close()
    assert.deepEqual(failed, {available: false, reason: 'ERR_SQLITE_ERROR'}, 'indisponibilidade explícita')
    withHermes(dir, db => {
      assert.ok(!tables(db).includes('synthetic_next'), 'a tabela da migração que falhou foi revertida')
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
      assert.equal(integrity(db), 'ok')
      assert.deepEqual(dump(db), content)
    })
    assert.equal(openT3(t3, manifest), EXPECTED_HEAD.id)
    const fixed = [...HERMES_MIGRATIONS, FUTURE_MIGRATION]
    for (let i = 0; i < 2; i++) withHermes(dir, db => assert.equal(count(db, 'hermes_migrations'), 3), fixed)
    assert.equal(fileHash(t3), before, 'statev2.sqlite inalterado')
    return {recoveredHead: 3}
  }},
  {id: 'HC3-E3', origin: 'E3', title: 'versão mais nova recusada sem escrita', run({dir}) {
    fs.mkdirSync(dir, {recursive: true})
    withHermes(dir, seedHermes, [...HERMES_MIGRATIONS, FUTURE_MIGRATION])
    const before = snapshotDir(dir)
    expectCode('HERMES_VERSION_NEWER', () => openHermes(dir))
    assert.deepEqual(snapshotDir(dir), before, 'nenhum arquivo criado, alterado ou removido')
    return {files: Object.keys(before).length}
  }},
  {id: 'HC3-E4', origin: 'E4', title: 'T3 no mesmo diretório ignora hermes.sqlite', run({dir, manifest, facts}) {
    const t3 = createT3(dir, manifest)
    withHermes(dir, seedHermes)
    const hermes = path.join(dir, HERMES_FILE), before = fileHash(hermes)
    assert.equal(openT3(t3, manifest), EXPECTED_HEAD.id)
    withDb(t3, db => db.prepare(T.threadAdd).run('thread-3', 't3-project'))
    assert.equal(fileHash(hermes), before, 'hermes.sqlite inalterado após escrita no T3')
    assert.deepEqual(facts.filesMentioningHermesDb, [], 'a persistência do T3 não cita hermes.sqlite')
    return {staticFilesChecked: facts.persistenceFilesChecked}
  }},
  {id: 'HC3-E5', origin: 'E5, E-P02', title: 'exclusão ou indisponibilidade concorrente', run({dir, manifest}) {
    const t3 = createT3(dir, manifest), exists = threadLookup(t3)
    return withHermes(dir, db => {
      seedHermes(db)
      const states = canonical(plain(db.prepare(H.nodeStates).all('hp-1')))
      assert.ok(exists('thread-1') && exists('thread-2'), 'conferência inicial')
      withDb(t3, other => other.prepare(T.threadDelete).run('thread-1')) // some entre a conferência e a gravação
      addLink(db, 'link-1', 'thread-1')
      addLink(db, 'link-2', 'thread-2')
      const status = links => links.map(l => l.status)
      const original = plain(db.prepare(H.linkAll).all())
      assert.deepEqual(status(reconcile(db, exists).links), ['orphan', 'active'])
      const away = t3 + '.away'
      fs.renameSync(t3, away)
      const offline = reconcile(db, exists).links
      assert.deepEqual(status(offline), ['unavailable', 'unavailable'])
      assert.deepEqual(offline.map(l => l.last_known), ['orphan', 'active'], 'indisponível não apaga o último estado')
      const edited = renameProject(db, {projectId: 'hp-1', subject: 's', key: 'k', title: 'Editado sem o T3', expectedRevision: 1, lineage: lineageOf(db)})
      assert.equal(edited.revision, 2, 'projeto segue editável')
      fs.renameSync(away, t3)
      const back = reconcile(db, exists).links
      assert.deepEqual(status(back), ['orphan', 'active'])
      assert.deepEqual(back.map(l => [l.external_id, l.provenance]), original.map(l => [l.external_id, l.provenance]))
      assert.equal(canonical(plain(db.prepare(H.nodeStates).all('hp-1'))), states, 'nenhuma conclusão automática')
      assert.equal(integrity(db), 'ok')
      return {orphans: 1, unavailableObserved: 2}
    })
  }},
  {id: 'HC3-E6', origin: 'E6, E-P03', title: 'backup e restauração independentes', run({dir, manifest}) {
    const t3 = createT3(dir, manifest), backup = path.join(dir, 'hermes-backup.sqlite')
    let info, oldRequest
    withHermes(dir, db => {
      seedHermes(db)
      addLink(db, 'link-1', 'thread-1')
      const lineage = lineageOf(db)
      const first = {projectId: 'hp-1', subject: 's', key: 'k1', title: 'Antes da cópia', expectedRevision: 1, lineage}
      renameProject(db, first)
      assert.equal(renameProject(db, first).replayed, true, 'repetição devolve o resultado anterior')
      expectCode('IDEMPOTENCY_CONFLICT', () => renameProject(db, {...first, title: 'Outro conteúdo'}))
      info = backupHermes(db, backup)
      oldRequest = {...first, key: 'k2', title: 'Depois da cópia', expectedRevision: 2}
      renameProject(db, oldRequest)
      expectCode('HERMES_WRITER_BUSY', () => restoreHermes(dir, backup, info))
    })
    withDb(t3, db => db.prepare(T.threadDelete).run('thread-1'))
    const t3Before = fileHash(t3), live = path.join(dir, HERMES_FILE), liveBefore = fileHash(live)

    const corrupt = path.join(dir, 'corrupt.sqlite'), bytes = fs.readFileSync(backup)
    bytes.fill(0xff, 4096, Math.min(bytes.length, 12288))
    fs.writeFileSync(corrupt, bytes)
    expectCode('BACKUP_HASH_MISMATCH', () => restoreHermes(dir, corrupt, info))
    // Mesmo com o hash "certo", a estrutura danificada não passa: basta qualquer recusa.
    assert.throws(() => restoreHermes(dir, corrupt, {...info, sha256: fileHash(corrupt)}))
    const newerDir = path.join(dir, 'newer'), newer = path.join(dir, 'newer.sqlite')
    fs.mkdirSync(newerDir)
    const newerInfo = withHermes(newerDir, db => backupHermes(db, newer), [...HERMES_MIGRATIONS, FUTURE_MIGRATION])
    expectCode('HERMES_VERSION_NEWER', () => restoreHermes(dir, newer, newerInfo))
    assert.equal(fileHash(live), liveBefore, 'recusas não alteram o banco vivo')

    const previous = restoreHermes(dir, backup, info)
    assert.equal(fileHash(previous), liveBefore, 'estado anterior preservado')
    const commandKeys = db => plain(db.prepare(H.idemKeys).all()).map(row => row.key)
    const previousKeys = withDb(previous, commandKeys, {readOnly: true})
    const report = withHermes(dir, db => {
      const kept = commandKeys(db), omitted = previousKeys.filter(key => !kept.includes(key))
      assert.deepEqual(omitted, ['k2'], 'omissões relatadas')
      assert.deepEqual(counts(db), info.counts, 'contagens reconciliadas')
      const events = count(db, 'events')
      expectCode('STALE_LINEAGE', () => renameProject(db, oldRequest))
      assert.equal(count(db, 'events'), events, 'pedido antigo não gravou nada')
      const first = reconcile(db, threadLookup(t3)), second = reconcile(db, threadLookup(t3))
      assert.deepEqual(first.links.map(l => l.status), ['orphan'])
      assert.deepEqual([first.changed, second.changed], [1, 0], 'reconciliação repetível')
      assert.equal(count(db, 'events'), events + 1)
      assert.equal(renameProject(db, {...oldRequest, lineage: lineageOf(db)}).replayed, false, 'pedido com linhagem atual é aceito')
      return {orphans: 1, omittedCommands: omitted.length}
    })
    assert.equal(fileHash(t3), t3Before, 'T3 intocado pela restauração')
    return {...report, counts: info.counts}
  }},
  {id: 'HC3-E7', origin: 'E6, E-P05', title: 'portabilidade e reversibilidade', run({dir, manifest, workDir}) {
    const origin = path.join(dir, 'origin'), target = path.join(dir, 'target'), imported = path.join(dir, 'imported')
    const t3 = createT3(origin, manifest)
    for (const folder of [target, imported]) fs.mkdirSync(folder, {recursive: true})
    const content = withHermes(origin, db => { seedHermes(db); addLink(db, 'link-1', 'thread-1'); return dump(db) })
    const before = fileHash(path.join(origin, HERMES_FILE))
    fs.copyFileSync(path.join(origin, HERMES_FILE), path.join(target, HERMES_FILE), fs.constants.COPYFILE_EXCL)
    withHermes(target, db => {
      assert.deepEqual(dump(db), content, 'mesmos IDs e conteúdo')
      assert.deepEqual(reconcile(db, threadLookup(path.join(target, T3_FILE))).links.map(l => [l.status, l.last_known]), [['unavailable', 'active']])
    })
    // Exportação e importação lógicas, em ordem que respeita as chaves estrangeiras.
    const exported = JSON.parse(withHermes(origin, db => JSON.stringify(Object.fromEntries(
      ['meta', 'projects', 'nodes', 'links', 'events'].map(name => [name, plain(db.prepare(`SELECT * FROM ${name}`).all())])))))
    withHermes(imported, db => {
      transaction(db, () => {
        db.exec('PRAGMA defer_foreign_keys = ON; DELETE FROM meta;')
        for (const [table, rows] of Object.entries(exported)) for (const row of rows) {
          const columns = Object.keys(row)
          db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row))
        }
      })
      assert.deepEqual(dump(db), content, 'importação equivalente')
    })
    const text = JSON.stringify(content)
    assert.ok(![workDir, os.homedir()].some(value => text.includes(JSON.stringify(value).slice(1, -1))), 'nenhum caminho absoluto no conteúdo')
    assert.equal(fileHash(path.join(origin, HERMES_FILE)), before, 'origem preservada')
    fs.renameSync(path.join(origin, HERMES_FILE), path.join(origin, 'hermes.disabled'))
    assert.equal(openT3(t3, manifest), EXPECTED_HEAD.id, 'T3 abre sem o Hermes')
    return {importedTables: Object.keys(exported).length}
  }},
  {id: 'HC3-E8', origin: 'E-P04', title: 'eventos e quedas', run({dir}) {
    fs.mkdirSync(dir, {recursive: true})
    const event = sequence => ({sequence, payload: {sequence, type: 'run.finished'}}), total = 20
    const states = withHermes(dir, db => {
      seedHermes(db)
      // Desordem e repetição, com a lacuna 5 deixada de propósito.
      assert.equal(ingest(db, [3, 1, 2, 2, 7, 4, 6, 1, 8].map(event)), 7)
      assert.equal(cursorOf(db), 4, 'o cursor para antes da lacuna')
      expectCode('EVENT_CONTENT_CONFLICT', () => ingest(db, [{sequence: 3, payload: {adulterado: true}}]))
      return canonical(plain(db.prepare(H.nodeStates).all('hp-1')))
    })
    // Queda real: um processo filho morre com a transação aberta.
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import {writeSync} from 'node:fs'
      import {DatabaseSync} from 'node:sqlite'
      const db = new DatabaseSync(process.env.HC3_CRASH_DB)
      db.exec('BEGIN IMMEDIATE')
      const {changes} = db.prepare("INSERT INTO evidence VALUES ('hp-1', 'synthetic-runs', 5, 'hn-2', 'parcial', 'candidate')").run()
      if (Number(changes) === 1) writeSync(1, 'HC3_IN_TRANSACTION')
      process.kill(process.pid, 'SIGKILL')
      setInterval(() => {}, 1000)`],
    {env: {...process.env, HC3_CRASH_DB: path.join(dir, HERMES_FILE)}, encoding: 'utf8', timeout: 30_000, windowsHide: true})
    if (child.error) throw new BlockedError('processo de queda não executou: ' + child.error.code)
    assert.match(child.stdout, /HC3_IN_TRANSACTION/, 'o filho chegou a escrever antes da queda')
    assert.notEqual(child.status, 0, 'o filho foi encerrado à força')
    return withHermes(dir, db => {
      assert.equal(integrity(db), 'ok')
      assert.equal(cursorOf(db), 4)
      assert.equal(count(db, 'evidence'), 7, 'escrita parcial descartada')
      const resume = Array.from({length: total - cursorOf(db)}, (_, i) => event(cursorOf(db) + 1 + i))
      assert.equal(ingest(db, resume), total - 7)
      assert.equal(ingest(db, resume), 0, 'repetição não duplica')
      assert.equal(cursorOf(db), total)
      const rows = plain(db.prepare(H.evidenceAll).all('hp-1', 'synthetic-runs'))
      assert.deepEqual(rows, Array.from({length: total}, (_, i) => ({sequence: i + 1, kind: 'candidate'})))
      assert.equal(canonical(plain(db.prepare(H.nodeStates).all('hp-1'))), states, 'nenhum aceite avançou')
      return {evidence: rows.length}
    })
  }},
  {id: 'HC3-E9', origin: 'E-P06', title: 'custo e concorrência', run({dir}) {
    fs.mkdirSync(dir, {recursive: true})
    const writes = 2000, samples = [], rssBefore = process.memoryUsage().rss
    const metrics = withHermes(dir, (db, file) => {
      seedHermes(db)
      const lineage = lineageOf(db), started = performance.now()
      for (let i = 1; i <= writes; i++) {
        const at = performance.now()
        renameProject(db, {projectId: 'hp-1', subject: 's', key: 'k' + i, title: 'Título ' + i, expectedRevision: i, lineage})
        samples.push(performance.now() - at)
      }
      const elapsed = performance.now() - started
      expectCode('HERMES_WRITER_BUSY', () => acquireWriter(dir))
      withDb(file, other => {
        other.exec('PRAGMA busy_timeout = 0')
        db.exec('BEGIN IMMEDIATE')
        db.prepare(H.projectSet).run('Não confirmado', 'hp-1')
        assert.equal(other.prepare(H.projectGet).get('hp-1').title, 'Título ' + writes, 'leitor vê só o confirmado')
        assert.throws(() => other.exec('BEGIN IMMEDIATE'), error => (error.errcode & 0xff) === 5, 'segundo escritor recebe SQLITE_BUSY')
        db.exec('ROLLBACK')
        other.exec('BEGIN IMMEDIATE; ROLLBACK;')
      })
      assert.equal(count(db, 'events'), writes)
      assert.equal(integrity(db), 'ok')
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      return {elapsedMs: round(elapsed), bytes: fs.statSync(file).size}
    })
    samples.sort((a, b) => a - b)
    return {writes, ...metrics, p50Ms: round(percentile(samples, 0.5)), p95Ms: round(percentile(samples, 0.95)), maxMs: round(samples.at(-1)), rssDeltaBytes: process.memoryUsage().rss - rssBefore}
  }},
  {id: 'HC3-E10', origin: 'E7', title: 'avanço das migrações do upstream', run({dir, manifest}) {
    const t3 = createT3(dir, manifest)
    const content = withHermes(dir, db => { seedHermes(db); addLink(db, 'link-1', 'thread-1'); return dump(db) })
    const hermes = path.join(dir, HERMES_FILE), before = fileHash(hermes)
    const upstream = [182, 183, 184].map(id => ({id, name: 'SyntheticUpstream' + id}))
    withDb(t3, db => transaction(db, () => {
      for (const {id, name} of upstream) db.prepare(T.migrationAdd).run(id, name)
      db.exec('ALTER TABLE synthetic_threads ADD COLUMN upstream_field TEXT; CREATE TABLE synthetic_upstream (id TEXT PRIMARY KEY);')
    }))
    assert.equal(openT3(t3, [...manifest, ...upstream]), 184)
    assert.equal(fileHash(hermes), before, 'hermes.sqlite inalterado pela atualização')
    withHermes(dir, db => {
      assert.deepEqual(dump(db), content)
      assert.equal(count(db, 'hermes_migrations'), HERMES_MIGRATIONS.length)
      assert.equal(reconcile(db, threadLookup(t3)).changed, 0, 'vínculo segue ativo')
    })
    return {upstreamHead: 184}
  }},
]

// ---------------------------------------------------------------- proteção de caminhos

const isInside = (child, parent) => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}
const LIVE_NAMES = /^(\.t3|\.hermes|\.claude|\.codex|\.cursor|t3[ -]?code.*|hermes[ -]?code.*)$/i
const LIVE_DATABASES = [T3_FILE, 'state.sqlite', HERMES_FILE, 'server-owner.sqlite']

// Resolve links simbólicos e junctions do trecho que já existe.
function realTarget(target) {
  const rest = []
  let current = path.resolve(target)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    rest.unshift(path.basename(current))
    current = parent
  }
  return path.join(fs.existsSync(current) ? fs.realpathSync.native(current) : current, ...rest)
}
function refuseWorkDir(target, {repoDir, liveRoots}) {
  if (!path.isAbsolute(target)) return 'deve ser caminho absoluto'
  const real = realTarget(target)
  if (real === path.parse(real).root) return 'não pode ser a raiz do disco'
  for (const root of [repoDir, HARNESS_REPO].map(realTarget)) if (isInside(real, root) || isInside(root, real)) return 'não pode estar dentro de um repositório nem contê-lo'
  if (isInside(realTarget(os.homedir()), real)) return 'não pode ser nem conter a pasta do usuário'
  for (const root of liveRoots.map(realTarget)) if (isInside(real, root) || isInside(root, real)) return 'não pode apontar para um perfil vivo'
  for (let current = real; ; current = path.dirname(current)) {
    if (LIVE_NAMES.test(path.basename(current))) return 'não pode apontar para um perfil vivo ou checkout'
    if (fs.existsSync(path.join(current, '.git'))) return 'não pode estar dentro de um repositório'
    if (LIVE_DATABASES.some(name => fs.existsSync(path.join(current, name)))) return 'há banco do T3 ou do Hermes no caminho'
    if (path.dirname(current) === current) break
  }
  if (fs.existsSync(real)) {
    if (!fs.statSync(real).isDirectory()) return 'não é uma pasta'
    if (fs.readdirSync(real).length) return 'deve estar vazia ou não existir'
  }
  return null
}
const liveRootsFrom = env => [path.join(os.homedir(), '.t3'), path.join(os.homedir(), '.hermes'), env.T3CODE_HOME, env.ATLAS_INSTANCE_ROOT, env.ATLAS_DATA_DIR]
  .filter(Boolean).map(value => path.resolve(value))

// ---------------------------------------------------------------- sanitização e fatos do repositório

function createSanitizer(paths) {
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let user = ''
  try { user = os.userInfo().username } catch { /* sem conta nomeada */ }
  const rules = Object.entries({...paths, '<HOME>': os.homedir()}).filter(([, value]) => value)
    .flatMap(([label, value]) => [...new Set([value, value.replaceAll('\\', '/'), value.replaceAll('\\', '\\\\')])].map(text => [label, text]))
    .sort((a, b) => b[1].length - a[1].length).map(([label, text]) => [new RegExp(escape(text), 'gi'), label])
  for (const [label, text] of [['<LOCAL_HOST>', os.hostname()], ['<USER>', user]]) if (text) rules.push([new RegExp('(?<![\\w-])' + escape(text) + '(?![\\w-])', 'gi'), label])
  rules.push([/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<EMAIL>'])
  return text => rules.reduce((out, [pattern, label]) => out.replace(pattern, label), String(text))
}

function parseManifest(source) {
  return [...source.matchAll(/^\s*\[\s*(\d+),\s*"(\w+)",/gm)].map(([, id, name]) => ({id: Number(id), name})).sort((a, b) => a.id - b.id)
}
// Somente leitura: não faz checkout, instalação nem atualização de índice.
function repositoryFacts(repoDir) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', repoDir, ...args], {encoding: 'utf8', windowsHide: true}).trim()
  let sha, dirty
  try { sha = git('rev-parse', 'HEAD'); dirty = git('status', '--porcelain', '--', PERSISTENCE) } catch { throw new UsageError('--repo-dir não é um checkout Git legível') }
  if (sha !== EXPECTED_SHA) throw new UsageError(`--repo-dir está em ${sha}; o ensaio exige ${EXPECTED_SHA}`)
  if (dirty) throw new UsageError('--repo-dir tem mudanças locais na persistência')
  const folder = path.join(repoDir, PERSISTENCE)
  const manifest = parseManifest(fs.readFileSync(path.join(folder, 'Migrations.ts'), 'utf8'))
  const files = fs.readdirSync(folder, {recursive: true}).map(String).filter(name => /\.(ts|cjs)$/.test(name))
  return {
    sha, manifest,
    facts: {persistenceFilesChecked: files.length, filesMentioningHermesDb: files.filter(name => fs.readFileSync(path.join(folder, name), 'utf8').includes(HERMES_FILE))},
  }
}

// ---------------------------------------------------------------- modos

async function loadSqlite() {
  try { ({DatabaseSync} = await import('node:sqlite')); return true } catch { return false }
}

// Só configuração: compila SQL em :memory: e testa funções puras. Não aplica ensaio nem toca em disco.
function selfCheck() {
  const checks = {
    '10 ensaios únicos e em ordem': () => assert.deepEqual(TRIALS.map(t => t.id), Array.from({length: 10}, (_, i) => 'HC3-E' + (i + 1))),
    'origens E1..E7 e E-P01..E-P06 cobertas': () => {
      const origins = new Set(TRIALS.flatMap(t => t.origin.split(', ')))
      assert.deepEqual([...origins].sort(), ['E-P01', 'E-P02', 'E-P03', 'E-P04', 'E-P05', 'E-P06', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7'])
    },
    'todo ensaio tem implementação': () => assert.ok(TRIALS.every(t => typeof t.run === 'function')),
    'SQL do Hermes compila': () => withDb(':memory:', db => {
      db.exec(CONTROL_SQL + HERMES_MIGRATIONS.map(m => m.sql).join('\n') + FUTURE_MIGRATION.sql)
      for (const sql of Object.values(H)) db.prepare(sql)
    }),
    'SQL do T3 sintético compila': () => withDb(':memory:', db => { db.exec(T3_SCHEMA); for (const sql of Object.values(T)) db.prepare(sql) }),
    'leitura do manifesto': () => assert.deepEqual(parseManifest('  [2, "B", () => x],\n  [1, "A", () => x],'), [{id: 1, name: 'A'}, {id: 2, name: 'B'}]),
    'recusa de pastas proibidas': () => {
      const options = {repoDir: path.join(os.tmpdir(), 'hc3-selfcheck-repo'), liveRoots: [path.join(os.tmpdir(), 'hc3-selfcheck-live')]}
      const refused = ['relativo', path.parse(os.tmpdir()).root, os.homedir(), HARNESS_REPO, path.join(HARNESS_REPO, 'x', 'y'), options.repoDir, path.join(options.repoDir, 'x'),
        path.join(options.liveRoots[0], 'x'), path.join(os.homedir(), '.t3', 'userdata'), path.join(os.homedir(), '.hermes')]
      for (const target of refused) assert.ok(refuseWorkDir(target, options), 'deveria recusar um caminho proibido')
    },
    'sanitização': () => {
      const clean = createSanitizer({'<WORK_DIR>': path.join(os.homedir(), 'w')})(`${path.join(os.homedir(), 'w', 'a')} ${os.homedir()} ${os.hostname()} pessoa@example.org`)
      assert.equal(clean, `<WORK_DIR>${path.sep}a <HOME> <LOCAL_HOST> <EMAIL>`)
    },
  }
  return Object.entries(checks).map(([name, check]) => {
    try { check(); return {name, ok: true} } catch (error) { return {name, ok: false, error: createSanitizer({})(error.message)} }
  })
}

async function dryRun() {
  console.log('HC3-E1..E10 · modo: DRY-RUN (nenhum ensaio executado, nenhum arquivo gravado)')
  console.log(`node ${process.version} · ${process.platform}/${process.arch}`)
  const available = await loadSqlite()
  console.log('node:sqlite: ' + (available ? 'disponível, SQLite ' + withDb(':memory:', db => db.prepare('SELECT sqlite_version() AS v').get().v) : 'INDISPONÍVEL'))
  const checks = available ? selfCheck() : []
  for (const {name, ok, error} of checks) console.log(`configuração: ${ok ? 'OK' : 'FALHA'} · ${name}${error ? ' · ' + error : ''}`)
  for (const {id, origin, title} of TRIALS) console.log(`${id} · origem: ${origin} · ${title} · status: NOT_RUN`)
  console.log(`resumo: ${TRIALS.length} ensaios, ${TRIALS.length} NOT_RUN`)
  return available && checks.every(c => c.ok) ? 0 : 1
}

async function run({workDir, repoDir}) {
  if (!workDir || !repoDir) throw new UsageError('--run exige --work-dir e --repo-dir')
  if (!path.isAbsolute(repoDir)) throw new UsageError('--repo-dir deve ser caminho absoluto')
  const refusal = refuseWorkDir(workDir, {repoDir, liveRoots: liveRootsFrom(process.env)})
  if (refusal) throw new UsageError('--work-dir recusado: ' + refusal)
  const {sha, manifest, facts} = repositoryFacts(repoDir)
  const sqlite = await loadSqlite()
  workDir = realTarget(workDir)
  fs.mkdirSync(workDir, {recursive: true})
  const sanitize = createSanitizer({'<WORK_DIR>': workDir, '<REPO_DIR>': repoDir}), lines = [], results = []
  const log = line => { const clean = sanitize(line); lines.push(clean); console.log(clean) }
  log(`HC3-E1..E10 · modo: RUN · simulação de referência · node ${process.version} · ${process.platform}/${process.arch} · hermes-code ${sha}`)
  for (const trial of TRIALS) {
    const dir = path.join(workDir, trial.id.toLowerCase()), started = performance.now(), result = {id: trial.id, origin: trial.origin, title: trial.title}
    try {
      if (!sqlite) throw new BlockedError('node:sqlite indisponível')
      const head = manifest.at(-1)
      if (head?.id !== EXPECTED_HEAD.id || head.name !== EXPECTED_HEAD.name) throw new BlockedError('manifesto de migrações do T3 diferente do esperado')
      Object.assign(result, {status: 'PASS', details: trial.run({dir, manifest, facts, workDir})})
    } catch (error) {
      Object.assign(result, {status: error instanceof BlockedError ? 'BLOCKED' : 'FAIL', error: sanitize(error.message)})
    }
    result.durationMs = round(performance.now() - started)
    results.push(result)
    log(`${result.id} · ${result.status} · ${result.durationMs} ms${result.error ? ' · ' + result.error : ' · ' + JSON.stringify(result.details)}`)
    // Em falha, a pasta do ensaio fica para diagnóstico.
    if (result.status === 'PASS') fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
  }
  const has = status => results.some(r => r.status === status)
  const recommendation = has('FAIL') ? {strategy: 'B', reason: 'garantia de C não demonstrada: corrigir a proposta ou reavaliar B'}
    : has('BLOCKED') ? {strategy: null, reason: 'inconclusivo: há ensaio bloqueado'}
      : {strategy: 'C', reason: 'condicional: falta a integração real contra o código fixado, a revisão independente e a ratificação de Pedro'}
  log(`recomendação: ${recommendation.strategy ?? 'nenhuma'} · ${recommendation.reason}`)
  const report = {
    schema: 'hc3-trials/1', scope: 'reference-simulation', realIntegration: 'NOT_RUN', repositorySha: sha, harnessSha256: fileHash(HERE),
    environment: {node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length, memoryBytes: os.totalmem()},
    generatedAt: new Date().toISOString(), results, recommendation,
  }
  const outputs = {'hc3-report.json': sanitize(JSON.stringify(report, null, 2)) + '\n', 'hc3-run.log': lines.join('\n') + '\n'}
  for (const [name, text] of Object.entries(outputs)) fs.writeFileSync(path.join(workDir, name), text, {flag: 'wx'})
  fs.writeFileSync(path.join(workDir, 'SHA256SUMS.txt'), Object.entries(outputs).map(([name, text]) => `${sha256(text)}  ${name}\n`).join(''), {flag: 'wx'})
  return has('FAIL') ? 1 : has('BLOCKED') ? 3 : 0
}

function parseArguments(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--run' || flag === '--dry-run') options[flag.slice(2)] = true
    else if (flag === '--work-dir' || flag === '--repo-dir') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new UsageError(flag + ' exige um caminho')
      options[flag === '--work-dir' ? 'workDir' : 'repoDir'] = value
    } else throw new UsageError('argumento desconhecido')
  }
  if (options.run && options['dry-run']) throw new UsageError('--run e --dry-run são excludentes')
  if (!options.run && (options.workDir || options.repoDir)) throw new UsageError('--work-dir e --repo-dir só valem com --run')
  return options
}

try {
  const options = parseArguments(process.argv.slice(2))
  process.exitCode = options.run ? await run(options) : await dryRun()
} catch (error) {
  console.error(createSanitizer({})(error instanceof UsageError ? 'uso recusado: ' + error.message : error.stack))
  process.exitCode = error instanceof UsageError ? 2 : 1
}
