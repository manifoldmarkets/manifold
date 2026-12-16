import { ENV } from './envs/constants'

export const LEARN_STEPS_ENABLED = ENV === 'DEV'
export const LEARN_STEPS = ['loan-chest', 'quests'] as const
export type LearnStep = (typeof LEARN_STEPS)[number]
