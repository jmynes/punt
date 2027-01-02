'use client'

import { Loader2 } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useSystemSettings, useUpdateSystemSettings } from '@/hooks/queries/use-system-settings'

export function ChatSettingsForm() {
  const { data: settings, isLoading, error } = useSystemSettings()
  const updateSettings = useUpdateSystemSettings()

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-zinc-500" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="text-center py-12 text-red-400">Failed to load settings: {error.message}</div>
    )
  }

  return (
    <Card className="bg-zinc-900/50 border-zinc-800">
      <CardHeader>
        <CardTitle className="text-base text-zinc-100">Claude Chat</CardTitle>
        <CardDescription>
          Users can always use the chat with their own Anthropic API key. The setting below adds a
          second provider they can choose.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="claudeCliChatEnabled" className="text-zinc-300 cursor-pointer">
              Allow the Claude CLI provider (experimental)
            </Label>
            <p className="text-xs text-zinc-500">
              Users upload their Claude sign-in, and each of their chat messages runs the{' '}
              <code>claude</code> program on this server with it. The program gets PUNT&apos;s own
              tools and no others, and none of the server&apos;s secrets, but it runs under the same
              account as PUNT. Switch this on only if you trust the people who have an account here.
              It needs a current version of the Claude CLI on the server.
            </p>
          </div>
          <Switch
            id="claudeCliChatEnabled"
            checked={settings?.claudeCliChatEnabled ?? false}
            disabled={updateSettings.isPending}
            onCheckedChange={(checked) =>
              updateSettings.mutate({ claudeCliChatEnabled: checked === true })
            }
            className="data-[state=checked]:bg-amber-600"
          />
        </div>
      </CardContent>
    </Card>
  )
}
