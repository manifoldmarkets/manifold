// The rule is a no-restricted-syntax configuration, so these fixtures run
// through ESLint itself, with the parser the backend packages lint with.
type LintMessage = { ruleId: string | null; message: string; fatal?: boolean }
type LinterLike = {
  defineParser(name: string, parser: unknown): void
  verify(code: string, config: unknown): LintMessage[]
}
const { Linter } = jest.requireActual('eslint') as {
  Linter: new () => LinterLike
}
const rule = jest.requireActual('../eslint-sql-quote-rule')

const linter = new Linter()
linter.defineParser('ts', jest.requireActual('@typescript-eslint/parser'))

const reports = (code: string) => {
  const messages = linter.verify(code, {
    parser: 'ts',
    parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
    rules: { 'no-restricted-syntax': rule },
  })
  // A fixture that does not parse would otherwise count as "not flagged".
  expect(messages.filter((m) => m.fatal)).toEqual([])
  return messages.filter((m) => m.ruleId === 'no-restricted-syntax')
}

// Fixtures are plain strings, so ${...} below is source text for the linter.
describe('quoted interpolation in SQL is reported', () => {
  it.each([
    // An argument of a pg-promise query method.
    "pg.map(`select id from users where id = '${id}'`, [], (r) => r.id)",
    "tx.none(`update users set name = '${name}' where id = $1`, [id])",
    "pg.manyOrNone<{ id: string }>(`select id from contracts where close_time > now() - interval '${hours} hours'`)",
    "pg.multi(`select 1 from txns where data->>'${key}' is not null; select 2`)",
    "pgp.as.format(`between ${anchor} - interval '${memory}' and ${anchor}`, [userId])",
    // An argument of a sql-builder function.
    "orderBy(`importance_score * (case when is_group_member(id, '${uid}') then 1 else 0.5 end) desc`)",
    "where(`name ilike '%${term}%'`)",
    // Comparisons other than equality, and JSON arrows.
    "where(`created_time > '${cutoff}'`)",
    "where(`close_time <= '${cutoff}'`)",
    "orderBy(`(data->'${field}')::numeric desc`)",
    // A branch of a conditional passed to either.
    "pg.map(mine ? `select * from contract_bets where user_id = '${uid}'` : `select * from contract_bets`)",
    "where(uid && `creator_id = '${uid}'`)",
    // SQL held under a name that says so.
    "const where = `where c.created_time < now() - interval '${hours} hours'`",
    "const creatorFilter = creatorId ? `creator_id = '${creatorId}'` : ''",
    "const otherVisibilitySQL = `or (visibility = 'unlisted' and creator_id='${uid}')`",
    "let query = ''; query += `and outcome_type = '${contractType}'`",
    "const sortFields = { score: { sql: `coalesce(data->>'rank', '${fallback}')` } }",
    // Fragments built inside a function that returns SQL.
    "function bulkUpdateDataQuery(updates) { const values = updates.map((u) => `(${u.id}, '${JSON.stringify(u)}'::jsonb)`); return values.join(',') }",
    "const getLimitOrdersQueryAndValues = (bets) => bets.map((bet) => `('${bet.id}', '${bet.data}'::jsonb)`)",
  ])('%s', (code) => {
    expect(reports(code).length).toBeGreaterThan(0)
  })
})

describe('text that is not SQL is left alone', () => {
  it.each([
    // Prose that happens to use a SQL word, or a quote after = ( or a comma.
    "const message = `Please select '${choice}'`",
    "log(`Failed to update '${name}' (id='${id}')`)",
    "log.error(`Could not delete '${file}', '${other}' is still open`)",
    "throw new APIError(404, `The requested route '${path}' does not exist, select another`)",
    "const note = `Admin ${uid} set values to '${status}' where needed`",
    "const html = `<a href='${url}'>select</a>`",
    "const lines = names.map((name) => `insert ('${name}') here`)",
    // The row mapper of a query is not SQL either.
    "pg.map(`select id from users`, [], (r) => `user ('${r.id}') will update`)",
  ])('%s', (code) => {
    expect(reports(code)).toEqual([])
  })
})

describe('SQL that passes values as parameters is left alone', () => {
  it.each([
    "pg.map(`select * from users where id = $1 and name ilike '%' || $2 || '%'`, [id, term])",
    "pg.map(`select ${columns} from contracts where visibility = 'public' and id = $1`, [id])",
    "const where = `where mechanism in ${MULTI_CPMM_MECHANISMS_SQL} and token = 'MANA'`",
    'pg.none(`update users set data = data || $1 where created_time > now() - interval $2`, [data, `${days} days`])',
    "where('contract_id = ${contractId}', { contractId })",
    // A template passed as a value is data, whatever it says.
    "pg.one('select $1::text as message', `Please select '${choice}'`)",
    "pg.map('select id from users where name = $1', `user ('${name}')`, (r) => r.id)",
    "where('label = $1', `update ('${label}')`)",
    "pgp.as.format('select $1, $2', cond ? `values ('${a}')` : `values ('${b}')`)",
  ])('%s', (code) => {
    expect(reports(code)).toEqual([])
  })
})
