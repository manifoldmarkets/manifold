import { uniqBy } from 'lodash'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'

import type { ValidatedAPIParams } from 'common/api/schema'
import type { Task } from 'common/todo'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { api } from 'web/lib/api/api'

export function useTodos() {
  const [tasks, setTasks] = usePersistentLocalState<Task[]>([], 'todos-5')
  const { data, refresh: refreshCategories } = useAPIGetter(
    'get-categories',
    {}
  )
  const [selectedCategoryId, setSelectedCategoryId] = useState(-1)

  // Moving the last assignment out of a shared category can remove it.
  useEffect(() => {
    if (
      data &&
      selectedCategoryId !== -1 &&
      !data.categories.some((category) => category.id === selectedCategoryId)
    ) {
      setSelectedCategoryId(-1)
    }
  }, [data, selectedCategoryId])

  useEffect(() => {
    const loadTasks = async () => {
      try {
        const result = await api('get-tasks', {})
        setTasks(uniqBy([...tasks, ...result.tasks], 'id'))
      } catch (error) {
        console.error('Failed to load tasks:', error)
      }
    }
    loadTasks()
  }, [])

  const createTodo = async (text: string, priority: number) => {
    try {
      const newTask = await api('create-task', {
        text,
        category_id: selectedCategoryId,
        priority,
      })
      setTasks([...tasks, newTask])
      return true
    } catch {
      toast.error('Failed to create task')
      return false
    }
  }

  const updateTask = async (params: ValidatedAPIParams<'update-task'>) => {
    const { id, ...updates } = params
    setTasks(
      tasks.map((task) => (task.id === id ? { ...task, ...updates } : task))
    )
    try {
      await api('update-task', params)
    } catch {
      toast.error('Failed to update task')
      setTasks(tasks)
      return
    }
    if (
      updates.category_id !== undefined ||
      updates.assignee_id !== undefined
    ) {
      await refreshCategories()
    }
  }

  return {
    tasks,
    categories: data?.categories ?? [],
    refreshCategories,
    selectedCategoryId,
    setSelectedCategoryId,
    createTodo,
    updateTask,
  }
}
