// Run with: node --test web/components/editor/same-change.test.cjs
// The edit box keeps the documents it has held that the user's edits didn't
// make: the comment as it opened, and that after each link change the editor
// makes by itself, also when one lands while the user has typing in the box.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const { runInThisContext } = require('node:vm')
const ts = require('typescript')
const { Schema } = require('prosemirror-model')

const source = readFileSync(join(__dirname, 'same-change.ts'), 'utf8')
const output = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const loaded = { exports: {} }
runInThisContext(`(function(require, module, exports) { ${output}\n})`)(
  require,
  loaded,
  loaded.exports
)
const { applySameChange, withEditorChange } = loaded.exports

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    card: { group: 'block', atom: true, attrs: { url: {} } },
    mention: { group: 'inline', inline: true, atom: true, attrs: { id: {} } },
    text: { group: 'inline' },
  },
  marks: { link: { attrs: { href: {} } } },
})
const URL = 'https://example.org/rain'
const link = (text) =>
  schema.text(text, [schema.marks.link.create({ href: URL })])
const card = schema.nodes.card.create({ url: URL })
const mention = schema.nodes.mention.create({ id: 'm1' })
// A document from paragraphs (arrays of inline nodes or strings) and block nodes.
const doc = (...blocks) =>
  schema.node(
    'doc',
    null,
    blocks.map((b) =>
      Array.isArray(b)
        ? schema.node(
            'paragraph',
            null,
            b
              .filter((n) => n !== '')
              .map((n) => (typeof n === 'string' ? schema.text(n) : n))
          )
        : b
    )
  )
const same = (a, b) => assert.ok(a && a.eq(b), `${a} is not ${b}`)

test('nothing typed: the result is the changed document', () => {
  const base = doc([`See ${URL} for more.`])
  const after = doc(['See ', link('Rain'), '  for more.'])
  same(applySameChange(base, base, after), after)
})

test('no change at all: the base stays', () => {
  const base = doc(['Plain.'])
  const before = doc(['Plain. typed'])
  same(applySameChange(base, before, before), base)
})

test('typed after the link: the link change is made, the typing left out', () => {
  const base = doc([`See ${URL} for more.`])
  const before = doc([`See ${URL} for more. And this`])
  const after = doc(['See ', link('Rain'), '  for more. And this'])
  same(
    applySameChange(base, before, after),
    doc(['See ', link('Rain'), '  for more.'])
  )
})

test('typed before the link: positions are moved back past the typing', () => {
  const base = doc([`See ${URL} for more.`])
  const before = doc([`Well. See ${URL} for more.`])
  const after = doc(['Well. See ', mention, '  for more.'])
  same(
    applySameChange(base, before, after),
    doc(['See ', mention, '  for more.'])
  )
})

test('typed right up against the link, on either side', () => {
  const base = doc([`See ${URL} now`])
  same(
    applySameChange(
      base,
      doc([`See x${URL} now`]),
      doc(['See x', link('Rain'), ' now'])
    ),
    doc(['See ', link('Rain'), ' now'])
  )
  same(
    applySameChange(
      base,
      doc([`See ${URL}x now`]),
      doc(['See ', link('Rain'), 'x now'])
    ),
    doc(['See ', link('Rain'), ' now'])
  )
})

test('text deleted by the user: the change is still placed right', () => {
  const base = doc([`Hello there. See ${URL} now`])
  const before = doc([`Hello. See ${URL} now`])
  const after = doc(['Hello. See ', link('Rain'), ' now'])
  same(
    applySameChange(base, before, after),
    doc(['Hello there. See ', link('Rain'), ' now'])
  )
})

test('a preview card added at the end while the user types', () => {
  const base = doc([`See ${URL}`], ['Second line'])
  const before = doc([`See ${URL}`], ['Second line, longer'])
  const after = doc([`See ${URL}`], ['Second line, longer'], card)
  same(
    applySameChange(base, before, after),
    doc([`See ${URL}`], ['Second line'], card)
  )
})

test('typing in a repeated run of characters', () => {
  const base = doc([`aaa ${URL}`])
  const before = doc([`aaaa ${URL}`])
  const after = doc(['aaaa ', link('Rain')])
  same(applySameChange(base, before, after), doc(['aaa ', link('Rain')]))
})

test('folded changes add up: title link, then the card', () => {
  const opened = doc([`See ${URL} now`])
  const typed = doc([`See ${URL} now!`])
  const titled = doc(['See ', link('Rain'), ' now!'])
  const carded = doc(['See ', link('Rain'), ' now!'], card)
  const one = applySameChange(opened, typed, titled)
  const two = applySameChange(one, titled, carded)
  // The user takes the "!" off again: the box is the untouched document.
  same(two, doc(['See ', link('Rain'), ' now'], card))
})

test('typing on both sides of the link: not folded', () => {
  const base = doc([`See ${URL} now`])
  const before = doc([`Oh. See ${URL} now, then`])
  const after = doc(['Oh. See ', link('Rain'), ' now, then'])
  assert.equal(applySameChange(base, before, after), undefined)
})

test('the change touches what the user typed: not folded', () => {
  // The user typed the URL; the editor then links it.
  const base = doc(['See this'])
  const before = doc([`See this ${URL}`])
  const after = doc(['See this ', link('Rain')])
  assert.equal(applySameChange(base, before, after), undefined)
})

test('states: a change with nothing typed is added', () => {
  const opened = doc([`See ${URL} now`])
  const titled = doc(['See ', link('Rain'), ' now'])
  const states = withEditorChange([opened], opened, titled)
  assert.equal(states.length, 2)
  same(states[1], titled)
})

test('states: with typing in the box the change goes on the latest state', () => {
  const opened = doc([`See ${URL} now`])
  const titled = doc(['See ', link('Rain'), ' now'])
  const states = withEditorChange(
    [opened, titled],
    doc(['See ', link('Rain'), ' now!']),
    doc(['See ', link('Rain'), ' now!'], card)
  )
  assert.equal(states.length, 3)
  same(states[2], doc(['See ', link('Rain'), ' now'], card))
})

test('states: after an undo, a new change starts from the state the box is in', () => {
  const opened = doc([`See ${URL} now`])
  const titled = doc(['See ', link('Rain'), ' now'])
  // The user undid the title; the card then lands on the opened document.
  const states = withEditorChange(
    [opened, titled],
    opened,
    doc([`See ${URL} now`], card)
  )
  assert.equal(states.length, 3)
  same(states[2], doc([`See ${URL} now`], card))
})

test('states: one already there is not added again', () => {
  const opened = doc([`See ${URL} now`])
  const titled = doc(['See ', link('Rain'), ' now'])
  const states = [opened, titled]
  assert.equal(withEditorChange(states, opened, titled), states)
  // A change that comes to nothing, like a space added and taken out.
  assert.equal(withEditorChange(states, titled, titled), states)
})

test('states: a change that cannot be told from the typing adds nothing', () => {
  const opened = doc(['See this'])
  const states = [opened]
  assert.equal(
    withEditorChange(
      states,
      doc([`See this ${URL}`]),
      doc(['See this ', link('Rain')])
    ),
    states
  )
})
