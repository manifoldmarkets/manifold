import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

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

async function mount(failWrites = false) {
  closePage = openPage().close
  const task = { id: 1, category_id: 2, assignee_id: 'alice' }
  const own = { id: 1, name: 'Own' }
  const shared = { id: 2, name: 'Shared' }
  const errors: string[] = []
  const creates: unknown[] = []
  let categories = [own, shared]
  let reads = 0
  standIn({
    'react-hot-toast': { error: (message: string) => errors.push(message) },
    'web/lib/api/api': {
      api: async (path: string, params: object) => {
        if (path === 'get-tasks') return { tasks: [task] }
        if (path === 'get-categories') {
          reads++
          return { categories }
        }
        if (failWrites) throw new Error('Forbidden')
        if (path === 'create-task') {
          creates.push(params)
          return { id: 2, ...params }
        }
        assert.equal(path, 'update-task')
        if ('category_id' in params || 'assignee_id' in params)
          categories = [own]
        return { success: true }
      },
    },
  })
  // Give each mount fresh local storage and an empty API promise cache.
  reload(
    'web/components/tasks/use-todos',
    'web/hooks/use-api-getter',
    'web/hooks/use-persistent-local-state',
    'web/lib/util/local',
    'client-common/hooks/use-api-getter',
    'client-common/hooks/use-persistent-in-memory-state'
  )
  const { useTodos } = await import('./use-todos')
  let todos: ReturnType<typeof useTodos>
  await mountComponent(() => {
    todos = useTodos()
    return null
  })
  await settled(() => todos.setSelectedCategoryId(2))
  return { current: () => todos, reads: () => reads, creates, errors }
}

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
  const { current, errors } = await mount(true)
  await settled(() => current().createTodo('next', -1))
  assert.deepEqual(errors, ['Failed to create task'])
  assert.equal(current().tasks.length, 1)
})

test('shows an update error and rolls back without refreshing', async () => {
  const { current, errors, reads } = await mount(true)
  await settled(() => current().updateTask({ id: 1, category_id: -1 }))
  assert.deepEqual(errors, ['Failed to update task'])
  assert.equal(current().tasks[0].category_id, 2)
  assert.equal(reads(), 1)
})
