import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { isValidElement, type ReactElement } from 'react'

import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

let closePage: () => void
afterEach(async () => {
  await unmountAll()
  restoreModules()
  closePage()
})

const task = {
  id: 1,
  creator_id: 'alice',
  category_id: 2,
  assignee_id: 'alice',
  text: 'original',
  archived: false,
}
const own = { id: 1, name: 'Own' }
const shared = { id: 2, name: 'Shared' }
const bobTask = { ...task, id: 3, category_id: 3, assignee_id: 'bob' }
const bobCategory = { id: 3, name: 'Bob' }
const fail = () => {
  throw new Error('Forbidden')
}

function deferred() {
  let resolve!: (result: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { resolve, reject, reply: () => promise }
}

type Path = 'get-tasks' | 'get-categories' | 'update-task' | 'create-task'
type Account = string | null | undefined
type Options = {
  replies?: Partial<Record<Path, () => unknown>>
  storage?: Record<string, string>
  account?: Account
}

function setup(options: Options) {
  const page = openPage({ localStorage: options.storage })
  closePage = page.close
  const auth = { account: 'account' in options ? options.account : 'alice' }
  const replies = options.replies ?? {}
  const calls: Path[] = []
  const errors: string[] = []
  const creates: unknown[] = []
  let categories = [own, shared]
  standIn({
    'web/hooks/use-user': {
      // A cached profile can be present before auth is confirmed.
      useUser: () =>
        auth.account === null ? null : { id: auth.account ?? 'alice' },
      useIsAuthorized: () =>
        auth.account === undefined ? undefined : !!auth.account,
    },
    'react-hot-toast': { error: (message: string) => errors.push(message) },
    'web/lib/api/api': {
      api: async (path: Path, params: object) => {
        calls.push(path)
        if (path === 'create-task') creates.push(params)
        const reply = replies[path]
        if (reply) return reply()
        if (auth.account === 'bob') {
          if (path === 'get-tasks') return { tasks: [bobTask] }
          if (path === 'get-categories') return { categories: [bobCategory] }
        }
        if (path === 'get-tasks') return { tasks: [task] }
        if (path === 'get-categories') return { categories }
        if (path === 'create-task') return { id: 2, ...params }
        assert.equal(path, 'update-task')
        if ('category_id' in params || 'assignee_id' in params)
          categories = [own]
        return {
          success: true,
          category_id: 'category_id' in params ? params.category_id : 2,
        }
      },
    },
  })
  // Bind the storage helpers to this page's local storage.
  reload(
    'web/components/tasks/use-todos',
    'web/hooks/use-persistent-local-state',
    'web/lib/util/local'
  )
  return { auth, calls, replies, creates, errors, storage: page.localStorage }
}

async function mount(options: Options = {}) {
  const { auth, calls, ...rest } = setup(options)
  const { useTodos } = await import('./use-todos')
  let todos: ReturnType<typeof useTodos>
  const renders: (typeof todos)[] = []
  const { rerender } = await mountComponent(() => {
    todos = useTodos()
    renders.push(todos)
    return null
  })
  if (auth.account === 'alice')
    await settled(() => todos.setSelectedCategoryId(2))
  const switchAccount = async (next: Account) => {
    auth.account = next
    renders.length = 0
    await rerender()
  }
  return {
    current: () => todos,
    reads: () => calls.filter((path) => path === 'get-categories').length,
    calls,
    switchAccount,
    renders,
    ...rest,
  }
}

test('waits for confirmed auth and removes the unscoped cache', async () => {
  const { current, calls, storage, switchAccount } = await mount({
    account: undefined,
    storage: {
      'todos-5': JSON.stringify([task]),
      'todos-5-alice': JSON.stringify([task]),
    },
  })
  assert.deepEqual(calls, [])
  assert.deepEqual(current().tasks, [])
  assert.equal(storage.getItem('todos-5'), null)
  await switchAccount(null)
  assert.deepEqual(calls, [])
  await switchAccount('alice')
  assert.deepEqual(current().tasks, [task])
  await switchAccount(undefined)
  assert.deepEqual(current().tasks, [])
  assert.deepEqual(current().categories, [])
  assert.equal(current().canCreate, false)
})

test('never renders the previous account and persists tasks per user', async () => {
  const { current, switchAccount, renders, storage } = await mount()
  assert.deepEqual(current().tasks, [task])
  assert.equal(current().selectedCategoryId, 2)
  await switchAccount('bob')
  renders.forEach(({ tasks, categories, selectedCategoryId }) => {
    assert.ok(tasks.every((t) => t.id === bobTask.id))
    assert.ok(categories.every((c) => c.id === bobCategory.id))
    assert.equal(selectedCategoryId, -1)
  })
  assert.deepEqual(current().tasks, [bobTask])
  assert.deepEqual(current().categories, [bobCategory])
  assert.equal(storage.getItem('todos-5-alice'), JSON.stringify([task]))
  assert.equal(storage.getItem('todos-5-bob'), JSON.stringify([bobTask]))
  assert.equal(storage.getItem('todos-5'), null)
})

test('ignores late task and category reads across accounts', async () => {
  const tasks = deferred()
  const categories = deferred()
  const { current, switchAccount, replies } = await mount({
    replies: { 'get-tasks': tasks.reply, 'get-categories': categories.reply },
  })
  delete replies['get-tasks']
  delete replies['get-categories']
  await switchAccount('bob')
  await settled(() => {
    tasks.resolve({ tasks: [task] })
    categories.resolve({ categories: [shared] })
  })
  assert.deepEqual(current().tasks, [bobTask])
  assert.deepEqual(current().categories, [bobCategory])
})

test('ignores late writes and does not refresh for the old account', async () => {
  const create = deferred()
  const update = deferred()
  const { current, switchAccount, reads, storage } = await mount({
    replies: { 'create-task': create.reply, 'update-task': update.reply },
  })
  await settled(() => {
    current().createTodo('private', 0)
    current().updateTask({ id: 1, category_id: -1 })
  })
  await switchAccount('bob')
  await settled(() => {
    create.resolve({ ...task, id: 4 })
    update.resolve({ success: true, category_id: -1 })
  })
  assert.deepEqual(current().tasks, [bobTask])
  assert.equal(storage.getItem('todos-5-bob'), JSON.stringify([bobTask]))
  assert.equal(reads(), 2)
  assert.equal(current().canCreate, true)
})

test('replaces cached tasks with the server list, including deletions', async () => {
  const load = deferred()
  const cached = [
    { ...task, text: 'old' },
    { ...task, id: 2 },
  ]
  const { current, storage } = await mount({
    replies: { 'get-tasks': load.reply },
    storage: { 'todos-5-alice': JSON.stringify(cached) },
  })
  assert.deepEqual(current().tasks, cached)
  await settled(() => load.resolve({ tasks: [task] }))
  assert.deepEqual(current().tasks, [task])
  assert.equal(storage.getItem('todos-5-alice'), JSON.stringify([task]))
})

test('puts a task taken back from another assignee in the returned Inbox', async () => {
  const { current, calls } = await mount({
    replies: {
      'get-tasks': () => ({ tasks: [{ ...task, assignee_id: 'bob' }] }),
      'update-task': () => ({ success: true, category_id: -1 }),
    },
  })
  await settled(() => current().updateTask({ id: 1, assignee_id: 'alice' }))
  assert.deepEqual(current().tasks, [{ ...task, category_id: -1 }])
  assert.equal(calls.filter((path) => path === 'get-tasks').length, 1)
})

test('drops a task handed back to its creator, keeps one handed out by us', async () => {
  const theirs = { ...task, creator_id: 'bob', category_id: -1 }
  const ours = { ...task, id: 4, creator_id: 'alice', category_id: -1 }
  const { current } = await mount({
    replies: {
      'get-tasks': () => ({ tasks: [theirs, ours] }),
      'update-task': () => ({ success: true, category_id: -1 }),
    },
  })
  await settled(() => current().updateTask({ id: 1, assignee_id: 'bob' }))
  await settled(() => current().updateTask({ id: 4, assignee_id: 'bob' }))
  assert.deepEqual(current().tasks, [{ ...ours, assignee_id: 'bob' }])
})

test('refetches tasks if an old API omits the saved category', async () => {
  const { current, replies } = await mount({
    replies: { 'update-task': () => ({ success: true }) },
  })
  replies['get-tasks'] = () => ({ tasks: [{ ...task, category_id: -1 }] })
  await settled(() => current().updateTask({ id: 1, assignee_id: 'alice' }))
  assert.equal(current().tasks[0].category_id, -1)
})

test('a delayed edit response cannot undo a later move', async () => {
  const edit = deferred()
  const { current, replies } = await mount({
    replies: { 'update-task': edit.reply },
  })
  await settled(() => {
    current().updateTask({ id: 1, text: 'edited' })
  })
  delete replies['update-task']
  await settled(() => current().updateTask({ id: 1, category_id: 1 }))
  await settled(() => edit.resolve({ success: true, category_id: 2 }))
  assert.deepEqual(current().tasks, [
    { ...task, text: 'edited', category_id: 1 },
  ])
})

const changes = [
  { action: 'a move', change: { category_id: -1 } },
  { action: 'reassignment', change: { assignee_id: 'bob' } },
]
changes.forEach(({ action, change }) => {
  test(`refreshes after ${action} and creates in Inbox`, async () => {
    const { current, reads, creates } = await mount()
    assert.equal(current().selectedCategoryId, 2)
    await settled(() => current().updateTask({ id: 1, ...change }))
    assert.equal(reads(), 2)
    assert.deepEqual(
      current().categories.map((c) => c.id),
      [1]
    )
    assert.equal(current().selectedCategoryId, -1)
    await settled(() => current().createTodo('next', -1))
    assert.deepEqual(creates, [{ text: 'next', priority: -1, category_id: -1 }])
  })

  test(`blocks creation during ${action} and the category refresh`, async () => {
    const update = deferred()
    const refresh = deferred()
    const { current, replies, creates, reads } = await mount()
    replies['update-task'] = update.reply
    replies['get-categories'] = refresh.reply
    await settled(() => {
      current().updateTask({ id: 1, ...change })
    })
    await settled(() => current().createTodo('early', -1))
    assert.deepEqual(creates, [])
    assert.equal(current().canCreate, false)
    await settled(() => update.resolve({ success: true, category_id: -1 }))
    assert.equal(reads(), 2)
    await settled(() => current().createTodo('still early', -1))
    assert.deepEqual(creates, [])
    assert.equal(current().canCreate, false)
    await settled(() => refresh.resolve({ categories: [own] }))
    assert.equal(current().canCreate, true)
    await settled(() => current().createTodo('next', -1))
    assert.deepEqual(creates, [{ text: 'next', priority: -1, category_id: -1 }])
  })
})

test('falls back to Inbox and reports a failed category refresh', async () => {
  const { current, replies, errors, creates } = await mount()
  replies['get-categories'] = fail
  await settled(() => current().updateTask({ id: 1, assignee_id: 'bob' }))
  assert.equal(current().selectedCategoryId, -1)
  assert.deepEqual(errors, ['Failed to load categories'])
  assert.equal(current().tasks[0].assignee_id, 'bob')
  await settled(() => current().createTodo('next', -1))
  assert.deepEqual(creates, [{ text: 'next', priority: -1, category_id: -1 }])
})

test('returns to Inbox when the selection is archived', async () => {
  const { current, replies } = await mount()
  replies['get-categories'] = () => ({
    categories: [own, { ...shared, archived: true }],
  })
  await settled(() => current().refreshCategories())
  assert.equal(current().selectedCategoryId, -1)
})

test('rolling back a move leaves another task archived', async () => {
  const move = deferred()
  const other = { ...task, id: 2 }
  const { current, replies } = await mount({
    replies: {
      'get-tasks': () => ({ tasks: [task, other] }),
      'update-task': move.reply,
    },
  })
  await settled(() => {
    current().updateTask({ id: 1, category_id: -1 })
  })
  assert.equal(current().tasks[0].category_id, -1)
  delete replies['update-task']
  await settled(() => current().updateTask({ id: 2, archived: true }))
  await settled(() => move.reject(new Error('Forbidden')))
  assert.deepEqual(current().tasks, [task, { ...other, archived: true }])
})

test('restores only failed fields still holding the optimistic value', async () => {
  const save = deferred()
  const { current, replies } = await mount({
    replies: { 'update-task': save.reply },
  })
  await settled(() => {
    current().updateTask({ id: 1, text: 'rejected', priority: 1 })
  })
  assert.equal(current().tasks[0].text, 'rejected')
  delete replies['update-task']
  await settled(() =>
    current().updateTask({ id: 1, priority: 3, archived: true })
  )
  await settled(() => save.reject(new Error('Forbidden')))
  assert.deepEqual(current().tasks, [{ ...task, priority: 3, archived: true }])
})

test('appends a slow create without losing a later successful edit', async () => {
  const create = deferred()
  const { current } = await mount({ replies: { 'create-task': create.reply } })
  await settled(() => {
    current().createTodo('new', 0)
  })
  await settled(() => current().updateTask({ id: 1, archived: true }))
  const created = { ...task, id: 2, text: 'new' }
  await settled(() => create.resolve(created))
  assert.deepEqual(current().tasks, [{ ...task, archived: true }, created])
})

test('reports completion success or failure to the page', async () => {
  const { current, replies } = await mount()
  replies['update-task'] = fail
  await settled(async () => {
    assert.equal(await current().updateTask({ id: 1, completed: true }), false)
  })
  replies['update-task'] = () => ({ success: false, category_id: 2 })
  await settled(async () => {
    assert.equal(await current().updateTask({ id: 1, completed: true }), false)
  })
  delete replies['update-task']
  await settled(async () => {
    assert.equal(await current().updateTask({ id: 1, completed: true }), true)
  })
})

test('the inline editor displays the restored text after a rejected save', async (t) => {
  const save = deferred()
  const { replies } = setup({
    replies: {
      'get-tasks': () => ({ tasks: [{ ...task, category_id: -1 }] }),
      'update-task': save.reply,
    },
  })
  const { EditInPlaceInput } = await import(
    'web/components/widgets/edit-in-place'
  )
  let view!: ReactElement
  function Editor(props: Parameters<typeof EditInPlaceInput>[0]) {
    view = EditInPlaceInput(props)
    return null
  }

  // Mount just the page's editor, including its React key, without a DOM.
  function findEditor(node: unknown): ReactElement | null {
    if (Array.isArray(node)) return node.map(findEditor).find(Boolean) ?? null
    if (!isValidElement<{ children?: unknown }>(node)) return null
    if (node.type === Editor) return node
    const { children } = node.props
    // Draggable and Droppable use render props.
    return findEditor(
      typeof children === 'function'
        ? children({ draggableProps: {} }, {})
        : children
    )
  }
  const unused = () => null
  standIn({
    'web/components/widgets/edit-in-place': { EditInPlaceInput: Editor },
    'web/components/layout/page': { Page: unused },
    'web/components/layout/modal': { Modal: unused },
    'web/components/tasks/assign-user-modal': { AssignUserModal: unused },
    'web/components/widgets/dropdown-menu': {
      __esModule: true,
      default: unused,
    },
    'web/components/widgets/user-link': { UserAvatar: unused },
    'web/hooks/use-is-mobile': { useIsMobile: () => false },
    'next/router': { useRouter: () => ({}) },
    '@hello-pangea/dnd': {
      DragDropContext: unused,
      Draggable: unused,
      Droppable: unused,
    },
    'react-color': { CirclePicker: unused },
    'common/envs/constants': { isAdminId: () => false },
  })
  if (typeof Audio === 'undefined') {
    Object.assign(globalThis, { Audio: class {} })
    t.after(() => {
      Reflect.deleteProperty(globalThis, 'Audio')
    })
  }
  const { default: TodoPage } = await import('web/pages/todo')
  await mountComponent(() => {
    // The page keys its content by account inside the layout: render that
    // content in place.
    const layout = TodoPage() as ReactElement<{ children: ReactElement }>
    const content = layout.props.children.type as () => ReactElement
    return findEditor(content())
  })
  const displayed = () => view.props.children.props.children
  assert.equal(displayed(), 'original')
  await settled(() => view.props.onClick())
  await settled(() => view.props.onChange({ target: { value: 'rejected' } }))
  await settled(() => view.props.onBlur())
  assert.equal(displayed(), 'rejected')
  await settled(() => save.reject(new Error('Forbidden')))
  assert.equal(displayed(), 'original')
  await settled(() => view.props.onClick())
  assert.equal(view.props.value, 'original')

  // A fast rejection can arrive before the optimistic text renders.
  replies['update-task'] = fail
  await settled(() => view.props.onChange({ target: { value: 'retry' } }))
  await settled(() => view.props.onBlur())
  assert.equal(displayed(), 'original')
  await settled(() => view.props.onClick())
  assert.equal(view.props.value, 'original')
})

test('keeps a valid selection and skips refreshing on ordinary edits', async () => {
  const { current, reads } = await mount()
  await settled(() => current().updateTask({ id: 1, completed: true }))
  assert.equal(reads(), 1)
  await settled(() => current().setSelectedCategoryId(1))
  await settled(() => current().updateTask({ id: 1, category_id: 1 }))
  assert.equal(reads(), 2)
  assert.equal(current().selectedCategoryId, 1)
})

test('shows a create error and keeps the task list', async () => {
  const { current, errors } = await mount({ replies: { 'create-task': fail } })
  await settled(() => current().createTodo('next', -1))
  assert.deepEqual(errors, ['Failed to create task'])
  assert.equal(current().tasks.length, 1)
})

test('shows an update error and rolls back without refreshing', async () => {
  const { current, errors, reads } = await mount({
    replies: { 'update-task': fail },
  })
  await settled(() => current().updateTask({ id: 1, category_id: -1 }))
  assert.deepEqual(errors, ['Failed to update task'])
  assert.equal(current().tasks[0].category_id, 2)
  assert.equal(reads(), 1)
})
