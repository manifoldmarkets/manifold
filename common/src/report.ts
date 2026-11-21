import { Row } from './supabase/utils'

type Report = {
  id: string
  // Reporter user ID
  userId: string
  createdTime: number
  contentOwnerId: string
  contentType: ReportContentTypes
  contentId: string

  // in case the user would like to say why they reported the content
  description?: string

  // in the case of a comment, the comment's contract id
  parentId?: string
  parentType?: 'contract' | 'post' | 'user'
}

export type ReportContentTypes =
  | 'user'
  | 'comment'
  | 'contract'
  | 'post'
  | 'social_post'

export type ReportProps = Omit<Report, 'id' | 'createdTime' | 'userId'>

// A report as get-user-reports returns it: the stored row, plus the time the
// list is ordered by. created_time is null when the report has none; such a
// report sorts as the oldest. sort_time and id together are the cursor for the
// page after this row.
export type UserReport = Row<'reports'> & { sort_time: string }
