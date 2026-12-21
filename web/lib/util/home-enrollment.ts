import type { HomeLandingAssignment } from 'common/home/home-rollout'

// Only the mounted root page can attach its enrollment to Browse events.
let current: HomeLandingAssignment['enrollment']

export const getHomeEnrollment = () => current

export function setHomeEnrollment(
  enrollment: HomeLandingAssignment['enrollment']
) {
  current = enrollment
}
