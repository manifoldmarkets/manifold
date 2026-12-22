// The admin to-do feed: outstanding work that needs a person, gathered from
// the tools that own it. See backend/api/src/admin-get-todo.ts.

/**
 * - `overdue`: someone has already waited longer than they should.
 * - `todo`: real work, not yet late.
 * - `waiting`: not today's work. Blocked on someone outside the team, or a
 *   stale backlog to reconcile once. Shown so it isn't mistaken for something
 *   forgotten, and never counted as open.
 */
export type AdminTodoSeverity = 'overdue' | 'todo' | 'waiting'

export type AdminTodoEntry = {
  label: string
  sublabel?: string
  href?: string
}

export type AdminTodoItem = {
  id: string
  category: 'merch' | 'prizes' | 'payments' | 'perps'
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
  /** Items excluding `waiting`: what a badge should show. */
  openCount: number
  /** Sources that could not be read, so their work may be missing above. */
  failedSources: string[]
  generatedAt: number
}
