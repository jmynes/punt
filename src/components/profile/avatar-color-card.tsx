'use client'

import { Palette } from 'lucide-react'
import { useState } from 'react'
import { ColorPickerBody } from '@/components/tickets/label-select'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { getAvatarColor, getInitials } from '@/lib/utils'

interface AvatarColorCardProps {
  user: { id: string; avatarColor: string | null }
  displayName: string
  isDemo?: boolean
  onUserUpdate: (updates: { avatarColor: string | null }) => void
  onSessionUpdate: () => Promise<void>
}

/**
 * Card for choosing the background color of the fallback avatar.
 * The picker only reports the selected color; "Save avatar color" persists it.
 */
export function AvatarColorCard({
  user,
  displayName,
  isDemo = false,
  onUserUpdate,
  onSessionUpdate,
}: AvatarColorCardProps) {
  const [avatarColorLoading, setAvatarColorLoading] = useState(false)
  const [customAvatarColor, setCustomAvatarColor] = useState('')

  const pendingAvatarColor = /^#[0-9A-Fa-f]{6}$/.test(customAvatarColor) ? customAvatarColor : null
  const hasAvatarColorChange =
    pendingAvatarColor !== null &&
    pendingAvatarColor.toLowerCase() !== (user.avatarColor ?? '').toLowerCase()

  const handleAvatarColorChange = async (color: string | null) => {
    const previousColor = user.avatarColor
    onUserUpdate({ avatarColor: color })
    const done = color ? 'Avatar color updated' : 'Avatar color reset to default'
    if (isDemo) {
      // Shown until the page is reloaded: the demo keeps no account data
      showToast.success(done)
      return
    }
    setAvatarColorLoading(true)

    try {
      const res = await apiFetch('/api/me', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-tab-id': getTabId(),
        },
        body: JSON.stringify({ avatarColor: color }),
      })

      const data = await res.json()

      if (!res.ok) {
        onUserUpdate({ avatarColor: previousColor })
        throw new Error(data.error || 'Failed to update avatar color')
      }

      await onSessionUpdate()
      showToast.success(done)
    } catch (error) {
      showToast.error(error instanceof Error ? error.message : 'Failed to update avatar color')
    } finally {
      setAvatarColorLoading(false)
    }
  }

  return (
    <Card className="border-zinc-800 bg-zinc-900/50">
      <CardHeader className="pb-4">
        <div className="flex items-center gap-2">
          <Palette className="h-5 w-5 text-amber-500" />
          <CardTitle className="text-zinc-100">Avatar Color</CardTitle>
        </div>
        <CardDescription className="text-zinc-500">
          Choose a background color for your fallback avatar (shown when no photo is uploaded)
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          {/* Color preview (shows the picked color before it is saved) */}
          <div className="flex items-center gap-4">
            <Avatar className="h-16 w-16 ring-2 ring-zinc-700">
              <AvatarFallback
                className="text-xl font-semibold text-white"
                style={{
                  backgroundColor:
                    pendingAvatarColor || user.avatarColor || getAvatarColor(user.id),
                }}
              >
                {getInitials(displayName)}
              </AvatarFallback>
            </Avatar>
            <div className="text-sm text-zinc-400">
              {user.avatarColor ? (
                <span>
                  Custom color: <code className="text-amber-400">{user.avatarColor}</code>
                </span>
              ) : (
                <span>Using default color based on your ID</span>
              )}
            </div>
          </div>

          {/* Color picker */}
          <ColorPickerBody
            activeColor={customAvatarColor || user.avatarColor || getAvatarColor(user.id)}
            onColorChange={setCustomAvatarColor}
            isDisabled={avatarColorLoading}
          />

          {/* Save / reset buttons */}
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                if (pendingAvatarColor) {
                  handleAvatarColorChange(pendingAvatarColor)
                }
              }}
              disabled={avatarColorLoading || !hasAvatarColorChange}
            >
              Save avatar color
            </Button>
            {user.avatarColor && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setCustomAvatarColor('')
                  handleAvatarColorChange(null)
                }}
                disabled={avatarColorLoading}
                className="text-zinc-400 hover:text-zinc-200"
              >
                Reset to default
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
