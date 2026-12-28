'use client'

import { Loader2, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Button, LoadingButton } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { TimeScroller } from '@/components/ui/time-scroller'
import { useSprintSettings, useUpdateSprintSettings } from '@/hooks/queries/use-sprints'
import { useCtrlSave } from '@/hooks/use-ctrl-save'
import { useHasPermission } from '@/hooks/use-permissions'
import { PERMISSIONS } from '@/lib/permissions'
import {
  resolveStoryPointScale,
  STORY_POINT_SCALE_LABELS,
  STORY_POINT_SCALES,
  type StoryPointScale,
} from '@/lib/story-points'

interface SprintsTabProps {
  projectId: string
  projectKey: string
}

interface FormData {
  defaultSprintDuration: number
  autoCarryOverIncomplete: boolean
  defaultStartTime: string
  defaultEndTime: string
  storyPointScale: StoryPointScale
}

export function SprintsTab({ projectId, projectKey: _projectKey }: SprintsTabProps) {
  const { data: settings, isLoading } = useSprintSettings(projectId)
  // System-wide defaults come with the project's settings: the admin settings
  // endpoint is not readable by project admins who are not system admins
  const systemDefaults = settings?.systemDefaults
  const updateSettings = useUpdateSprintSettings(projectId)

  const canEditSettings = useHasPermission(projectId, PERMISSIONS.SPRINTS_MANAGE)

  // The scale in effect: the project's own, or the global default when the
  // project has none (`storyPointScale` is null then)
  const savedScale = resolveStoryPointScale(
    settings?.storyPointScale,
    systemDefaults?.storyPointScale,
  )

  const [formData, setFormData] = useState<FormData>({
    defaultSprintDuration: 14,
    autoCarryOverIncomplete: true,
    defaultStartTime: '09:00',
    defaultEndTime: '17:00',
    storyPointScale: 'sequential',
  })

  // Sync form data with fetched settings
  useEffect(() => {
    if (settings) {
      setFormData({
        defaultSprintDuration: settings.defaultSprintDuration,
        autoCarryOverIncomplete: settings.autoCarryOverIncomplete,
        defaultStartTime: settings.defaultStartTime,
        defaultEndTime: settings.defaultEndTime,
        storyPointScale: savedScale,
      })
    }
  }, [settings, savedScale])

  const hasChanges =
    settings &&
    (formData.defaultSprintDuration !== settings.defaultSprintDuration ||
      formData.autoCarryOverIncomplete !== settings.autoCarryOverIncomplete ||
      formData.defaultStartTime !== settings.defaultStartTime ||
      formData.defaultEndTime !== settings.defaultEndTime ||
      formData.storyPointScale !== savedScale)

  const handleSave = useCallback(async () => {
    if (!canEditSettings || !hasChanges) return

    updateSettings.mutate({
      defaultSprintDuration: formData.defaultSprintDuration,
      autoCarryOverIncomplete: formData.autoCarryOverIncomplete,
      defaultStartTime: formData.defaultStartTime,
      defaultEndTime: formData.defaultEndTime,
      // Sent only when it was changed: saving another setting must not turn
      // an inherited global default into the project's own scale
      ...(formData.storyPointScale !== savedScale && {
        storyPointScale: formData.storyPointScale,
      }),
    })
  }, [canEditSettings, hasChanges, formData, savedScale, updateSettings])

  const handleReset = useCallback(() => {
    if (settings) {
      setFormData({
        defaultSprintDuration: settings.defaultSprintDuration,
        autoCarryOverIncomplete: settings.autoCarryOverIncomplete,
        defaultStartTime: settings.defaultStartTime,
        defaultEndTime: settings.defaultEndTime,
        storyPointScale: savedScale,
      })
    }
  }, [settings, savedScale])

  const isAtSystemDefaults =
    formData.defaultSprintDuration === (systemDefaults?.defaultSprintDuration ?? 14) &&
    formData.autoCarryOverIncomplete === (systemDefaults?.autoCarryOverIncomplete ?? true) &&
    formData.defaultStartTime === (systemDefaults?.defaultStartTime ?? '09:00') &&
    formData.defaultEndTime === (systemDefaults?.defaultEndTime ?? '17:00') &&
    formData.storyPointScale ===
      resolveStoryPointScale(null, systemDefaults?.storyPointScale ?? null)

  const handleResetToSystemDefaults = useCallback(() => {
    setFormData({
      defaultSprintDuration: systemDefaults?.defaultSprintDuration ?? 14,
      autoCarryOverIncomplete: systemDefaults?.autoCarryOverIncomplete ?? true,
      defaultStartTime: systemDefaults?.defaultStartTime ?? '09:00',
      defaultEndTime: systemDefaults?.defaultEndTime ?? '17:00',
      storyPointScale: resolveStoryPointScale(null, systemDefaults?.storyPointScale ?? null),
    })
  }, [systemDefaults])

  const isValid = formData.defaultSprintDuration >= 1 && formData.defaultSprintDuration <= 90
  const isPending = updateSettings.isPending
  const isDisabled = !canEditSettings || isPending

  useCtrlSave({
    onSave: handleSave,
    enabled: !!hasChanges && isValid && !isDisabled,
  })

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="h-8 w-8 animate-spin text-zinc-500" />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-medium text-zinc-100">Sprint Settings</h3>
          <p className="text-sm text-zinc-500">
            Configure default sprint behavior for this project.
          </p>
        </div>
        {canEditSettings && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleResetToSystemDefaults}
            disabled={isDisabled || isAtSystemDefaults}
            className="border-zinc-700 text-zinc-300 hover:bg-zinc-800"
          >
            <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
            Reset to System Defaults
          </Button>
        )}
      </div>

      {/* Sprint Defaults Card */}
      <Card className="bg-zinc-900/50 border-zinc-800">
        <CardHeader>
          <CardTitle className="text-base text-zinc-100">Sprint Defaults</CardTitle>
          <CardDescription>
            These settings are used as defaults when creating new sprints.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Default Sprint Duration */}
          <div className="space-y-2">
            <Label htmlFor="sprint-duration" className="text-zinc-300">
              Default Sprint Duration (days)
            </Label>
            <Input
              id="sprint-duration"
              type="number"
              min={1}
              max={90}
              value={formData.defaultSprintDuration}
              onChange={(e) => {
                const value = Number.parseInt(e.target.value, 10)
                if (!Number.isNaN(value)) {
                  setFormData((prev) => ({ ...prev, defaultSprintDuration: value }))
                }
              }}
              className="bg-zinc-900 border-zinc-700 text-zinc-100 w-32"
              disabled={isDisabled}
            />
            <p className="text-xs text-zinc-500">
              The number of days a sprint lasts by default (1-90)
            </p>
          </div>

          {/* Default Start Time */}
          <div className="space-y-2">
            <Label className="text-zinc-300">Default Start Time</Label>
            <TimeScroller
              value={formData.defaultStartTime}
              onChange={(time) => setFormData((prev) => ({ ...prev, defaultStartTime: time }))}
              disabled={isDisabled}
            />
            <p className="text-xs text-zinc-500">
              The default start time for new sprints (e.g., 09:00 for 9 AM)
            </p>
          </div>

          {/* Default End Time */}
          <div className="space-y-2">
            <Label className="text-zinc-300">Default End Time</Label>
            <TimeScroller
              value={formData.defaultEndTime}
              onChange={(time) => setFormData((prev) => ({ ...prev, defaultEndTime: time }))}
              disabled={isDisabled}
            />
            <p className="text-xs text-zinc-500">
              The default end time for sprints (e.g., 17:00 for 5 PM)
            </p>
          </div>

          {/* Auto Carryover */}
          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label className="text-zinc-300">Auto-carryover incomplete tickets</Label>
              <p className="text-xs text-zinc-500">
                Automatically move incomplete tickets to the next sprint when completing a sprint
              </p>
            </div>
            <Switch
              checked={formData.autoCarryOverIncomplete}
              onCheckedChange={(checked) =>
                setFormData((prev) => ({ ...prev, autoCarryOverIncomplete: checked }))
              }
              disabled={isDisabled}
            />
          </div>

          {/* Story Point Scale */}
          <div className="space-y-2 pt-2">
            <Label className="text-zinc-300">Story Point Scale</Label>
            <p className="text-xs text-zinc-500">Choose the point scale used for this project.</p>
            <div className="flex flex-col gap-2 pt-1">
              {(Object.keys(STORY_POINT_SCALES) as StoryPointScale[]).map((scale) => (
                <label
                  key={scale}
                  className={`flex items-start gap-3 p-3 rounded-md border cursor-pointer transition-colors ${
                    formData.storyPointScale === scale
                      ? 'border-amber-600/50 bg-amber-950/20'
                      : 'border-zinc-800 hover:border-zinc-700'
                  } ${isDisabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  <input
                    type="radio"
                    name="storyPointScale"
                    value={scale}
                    checked={formData.storyPointScale === scale}
                    onChange={() => setFormData((prev) => ({ ...prev, storyPointScale: scale }))}
                    disabled={isDisabled}
                    className="mt-1 accent-amber-600"
                  />
                  <div>
                    <p className="text-sm font-medium text-zinc-200">
                      {STORY_POINT_SCALE_LABELS[scale]}
                    </p>
                    <p className="text-xs text-zinc-500 mt-0.5 font-mono">
                      {STORY_POINT_SCALES[scale].join(', ')}
                    </p>
                  </div>
                </label>
              ))}
            </div>
          </div>

          {/* Save/Reset buttons */}
          {canEditSettings && (
            <div className="flex items-center justify-end gap-2 pt-4">
              <Button
                variant="outline"
                onClick={handleReset}
                disabled={!hasChanges || isPending}
                className="border-zinc-700 text-zinc-300 hover:bg-zinc-800"
              >
                Reset
              </Button>
              <LoadingButton
                variant="primary"
                loading={isPending}
                loadingText="Saving..."
                onClick={handleSave}
                disabled={!hasChanges || !isValid}
              >
                Save Changes
              </LoadingButton>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
