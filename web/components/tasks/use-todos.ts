import { pick } from 'lodash'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'

import type { ValidatedAPIParams } from 'common/api/schema'
import type { Task, TaskCategory } from 'common/todo'
import {
  getPersistentLocalState,
  setPersistentLocalState,
} from 'web/hooks/use-persistent-local-state'
import { useIsAuthorized, useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { safeLocalStorage } from 'web/lib/util/local'

type TodoSession = {
  key: string
  isCurrent: () => boolean
  loadTasks: () => Promise<void>
  refreshCategories: () => Promise<void>
}

export function useTodos() {
  const user = useUser()
  const userId = useIsAuthorized() ? user?.id : undefined
  const key = userId && `todos-5-${userId}`
  const [session, setSession] = useState<TodoSession>()
  const [tasks, setTasks] = useState<Task[]>([])
  const [categories, setCategories] = useState<TaskCategory[]>([])
  const [selectedCategoryId, setSelectedCategoryId] = useState(-1)
  const [pendingChanges, setPendingChanges] = useState(0)

  useEffect(() => {
    safeLocalStorage?.removeItem('todos-5')
    setTasks(key ? getPersistentLocalState(key) ?? [] : [])
    setCategories([])
    setSelectedCategoryId(-1)
    setPendingChanges(0)
    if (!key) {
      setSession(undefined)
      return
    }

    let current = true
    let taskRead = 0
    let categoryRead = 0
    const loadTasks = async () => {
      const read = ++taskRead
      try {
        const result = await api('get-tasks', {})
        if (current && read === taskRead) setTasks(result.tasks)
      } catch (error) {
        if (current) console.error('Failed to load tasks:', error)
      }
    }

    // useAPIGetter shares its request cache across accounts for these props.
    const refreshCategories = async () => {
      if (!current) return
      const read = ++categoryRead
      try {
        const result = await api('get-categories', {})
        if (!current || read !== categoryRead) return
        setCategories(result.categories)
        setSelectedCategoryId((id) =>
          result.categories.some((c) => c.id === id && !c.archived) ? id : -1
        )
      } catch {
        if (!current || read !== categoryRead) return
        setSelectedCategoryId(-1)
        toast.error('Failed to load categories')
      }
    }

    setSession({ key, isCurrent: () => current, loadTasks, refreshCategories })
    loadTasks()
    refreshCategories()
    return () => {
      current = false
    }
  }, [key])

  // Hide the previous account even on the render before the effect resets it.
  const active = session?.key === key ? session : undefined
  useEffect(() => {
    if (active) setPersistentLocalState(active.key, tasks)
  }, [active, tasks])

  const canCreate = !!active && pendingChanges === 0
  const createTodo = async (text: string, priority: number) => {
    if (!canCreate || !active.isCurrent()) return false
    try {
      const newTask = await api('create-task', {
        text,
        category_id: selectedCategoryId,
        priority,
      })
      if (!active.isCurrent()) return false
      setTasks((previous) => [...previous, newTask])
      return true
    } catch {
      if (active.isCurrent()) toast.error('Failed to create task')
      return false
    }
  }

  const updateTask = async (params: ValidatedAPIParams<'update-task'>) => {
    if (!active?.isCurrent()) return false
    const { id, ...updates } = params
    const previous = tasks.find((task) => task.id === id)
    if (!previous) return false
    const membershipChange =
      updates.category_id !== undefined || updates.assignee_id !== undefined
    if (membershipChange) setPendingChanges((count) => count + 1)

    const changeTask = (change: (task: Task) => Task) =>
      setTasks((list) =>
        list.map((task) => (task.id === id ? change(task) : task))
      )
    changeTask((task) => ({ ...task, ...updates }))
    try {
      const result = await api('update-task', params)
      if (!active.isCurrent()) return false
      if (!result.success) throw new Error('Failed to update task')
      if (result.category_id === undefined) {
        // Older API servers don't return the effective category.
        await active.loadTasks()
      } else {
        // A later move may already have changed the category.
        const optimisticCategory = updates.category_id ?? previous.category_id
        if (result.category_id !== optimisticCategory) {
          changeTask((task) =>
            task.category_id === optimisticCategory
              ? { ...task, category_id: result.category_id }
              : task
          )
        }
      }
      if (
        updates.assignee_id !== undefined &&
        updates.assignee_id !== userId &&
        previous.creator_id !== userId
      ) {
        // Handed back to someone else: get-tasks won't return it to us now.
        setTasks((list) => list.filter((task) => task.id !== id))
      }
      if (membershipChange) await active.refreshCategories()
      return active.isCurrent()
    } catch {
      if (!active.isCurrent()) return false
      toast.error('Failed to update task')
      const fields = Object.keys(updates) as (keyof typeof updates)[]
      changeTask((task) => ({
        ...task,
        ...pick(
          previous,
          fields.filter((field) => task[field] === updates[field])
        ),
      }))
      return false
    } finally {
      if (membershipChange && active.isCurrent())
        setPendingChanges((count) => count - 1)
    }
  }

  return {
    tasks: active ? tasks : [],
    categories: active ? categories : [],
    refreshCategories: () => active?.refreshCategories(),
    selectedCategoryId: active ? selectedCategoryId : -1,
    setSelectedCategoryId,
    canCreate,
    createTodo,
    updateTask,
  }
}
