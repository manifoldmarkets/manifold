import { getDailyTopicStatus } from 'shared/daily-topic-quest'
import { APIHandler } from './helpers/endpoint'

export const getDailyTopicQuest: APIHandler<'get-daily-topic-quest'> = async (
  _,
  auth
) => ({ topic: await getDailyTopicStatus(auth.uid) })
