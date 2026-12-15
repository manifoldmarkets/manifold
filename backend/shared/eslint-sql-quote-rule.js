// Flags a template literal that puts an interpolated value inside SQL quotes,
// e.g. `where id = '${id}'`. Pass the value as a pg-promise parameter instead
// (`where id = $1`, [id]); pg-promise escapes it.
//
// Only templates in a SQL position are checked, so prose such as
// `Please select '${choice}'` in a log line or an error message is left alone:
//  - the first argument (the SQL text, not the values after it) of a
//    pg-promise query method (pg.map, tx.none, pgp.as.format, ...) or of a
//    sql-builder function (where, orderBy, ...), directly or as a branch of a
//    ?:, && / || or + expression;
//  - anything inside a variable, function, assignment or property whose name
//    says it holds SQL (sql, query, where, clause, filter).
//
// Within those, two patterns: a quote right before an interpolation in a
// template that reads as SQL, and a quote after `=`, `<`, `>` (so also `<>`,
// `<=`, `>=`, `!=` and the JSON arrows `->`, `->>`), `(`, `,` or `like`.
//
// This is a backstop, not a proof. Known limits:
//  - SQL assembled under a name that does not say SQL is not looked at;
//  - inside a name that does, every template is looked at, including one that
//    is passed there as a bound value;
//  - a fragment without one of the words select, update, insert, delete,
//    where, interval or values is only caught after those operators, so
//    `x between '${a}' and '${b}'` or `'${a}' || y` on its own is not;
//  - a quoted literal with fixed text before the value ('id-${x}'), string
//    concatenation, and quoting done inside a helper are not seen at all.
const message =
  'Interpolated value inside SQL quotes: pass it as a pg-promise parameter instead.'

const queryMethods =
  'none|one|oneOrNone|many|manyOrNone|any|result|multi|multiResult|map|each|query|stream|format'
const builders =
  'where|select|from|join|leftJoin|groupBy|orderBy|withClause|renderSql|buildSql'
const sqlName = '/sql|query|where|clause|filter/i'

const queryCall = `:matches(CallExpression[callee.property.name=/^(${queryMethods})$/], CallExpression[callee.name=/^(${builders})$/])`
const sqlNamed = `:matches(VariableDeclarator[id.name=${sqlName}], FunctionDeclaration[id.name=${sqlName}], AssignmentExpression[left.name=${sqlName}], Property[key.name=${sqlName}])`
// :first-child is the first element of the call's argument list: the SQL.
const sqlTemplate = `:matches(${queryCall} > TemplateLiteral:first-child, ${queryCall} > :matches(ConditionalExpression, LogicalExpression, BinaryExpression):first-child > TemplateLiteral, ${sqlNamed} TemplateLiteral)`

module.exports = [
  'error',
  {
    selector: `${sqlTemplate}:has(TemplateElement[value.raw=/\\b(select|update|insert|delete|where|interval|values)\\b/i]) > TemplateElement[tail=false][value.raw=/'%?$/]`,
    message,
  },
  {
    selector: `${sqlTemplate} > TemplateElement[tail=false][value.raw=/(=|<|>|\\(|,|like)\\s*'%?$/i]`,
    message,
  },
]
