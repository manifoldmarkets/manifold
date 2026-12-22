// The admin to-do feed: outstanding work that needs a person, gathered from
// the tools that own it. See backend/api/src/admin-get-todo.ts.

/**
 * - `overdue`: someone has already waited longer than they should.
 * - `todo`: real work, not yet late.
 * - `check`: we don't record whether this was done, so it is only a reminder.
 *   It can't be cleared, so it is never counted as open.
 * - `waiting`: not today's work, because it is blocked on someone outside the
 *   team. Shown so it isn't mistaken for something forgotten, and never
 *   counted as open.
 */
export type AdminTodoSeverity = 'overdue' | 'todo' | 'check' | 'waiting'

export type AdminTodoEntry = {
  label: string
  sublabel?: string
  href?: string
}

export type AdminTodoItem = {
  id: string
  category: 'merch' | 'prizes' | 'perps'
  severity: AdminTodoSeverity
  title: string
  detail: string
  /** The tool that owns the action. The feed itself never changes anything. */
  actionLabel: string
  actionHref: string
  /** Everything waiting; `entries` may list only the first few. */
  count: number
  entries: AdminTodoEntry[]
}

export type AdminTodo = {
  /** Most urgent first. */
  items: AdminTodoItem[]
  /** `overdue` and `todo` items: what a badge should show. */
  openCount: number
  /** Sources that could not be read, so their work may be missing above. */
  failedSources: string[]
  generatedAt: number
}
