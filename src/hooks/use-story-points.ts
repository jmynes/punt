'use client'

import { useMemo } from 'react'
import { useSprintSettings } from '@/hooks/queries/use-sprints'
import {
  DEFAULT_STORY_POINT_SCALE,
  getStoryPointValues,
  resolveStoryPointScale,
  type StoryPointScale,
} from '@/lib/story-points'

/**
 * Returns the active story point scale and values for a given project.
 *
 * Resolution order: project override > global default > 'sequential'
 *
 * Both come from the project's sprint settings, which every member may read.
 * This runs on each board and backlog load for every user, so it must not use
 * the admin-only system settings (GET /api/admin/settings answers 403 to
 * everyone else, and the global default was then ignored for them).
 */
export function useStoryPointScale(projectId: string) {
  const { data: sprintSettings } = useSprintSettings(projectId)

  return useMemo(() => {
    const projectScale = sprintSettings?.storyPointScale ?? null
    const globalScale = sprintSettings?.systemDefaults?.storyPointScale ?? null

    const effectiveScale = resolveStoryPointScale(projectScale, globalScale)
    const values = getStoryPointValues(effectiveScale)

    return {
      scale: effectiveScale,
      values,
      /** Whether the project has its own override (not using global default). */
      isProjectOverride: projectScale !== null,
      /** The global default scale. */
      globalScale: (globalScale ?? DEFAULT_STORY_POINT_SCALE) as StoryPointScale,
    }
  }, [sprintSettings?.storyPointScale, sprintSettings?.systemDefaults?.storyPointScale])
}
