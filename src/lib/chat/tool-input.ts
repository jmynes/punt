/**
 * What the chat tools accept. The model writes a tool's input and the API does
 * not check it against `input_schema` (src/lib/chat/tools.ts), so it is checked
 * here before a tool runs. A test keeps the two in step.
 */

import { z } from 'zod'
import { RESOLUTIONS } from '@/types'
import type { ChatToolName } from './tools'

const required = z.string().trim().min(1)
/** Left out and null mean the same: the model often sends null for "none". */
const optional = z.string().nullish()
const type = z.enum(['epic', 'story', 'task', 'bug', 'subtask']).optional()
const priority = z.enum(['lowest', 'low', 'medium', 'high', 'highest', 'critical']).optional()

export const toolInputSchemas = {
  list_tickets: z.strictObject({
    projectKey: required,
    column: optional,
    type,
    priority,
    assignee: optional,
    sprint: optional,
    resolution: optional,
    search: optional,
    limit: z.number().int().min(1).optional(),
  }),
  get_ticket: z.strictObject({ key: required }),
  create_ticket: z.strictObject({
    projectKey: required,
    title: required,
    description: optional,
    type,
    priority,
    assignee: optional,
    storyPoints: z.number().nullish(),
    sprint: optional,
    labels: z.array(z.string()).nullish(),
    parent: optional,
  }),
  // Here null is a value: it clears the field
  update_ticket: z.strictObject({
    key: required,
    title: required.optional(),
    description: optional,
    type,
    priority,
    column: optional,
    assignee: optional,
    storyPoints: z.number().nullish(),
    sprint: optional,
    resolution: z.enum(RESOLUTIONS).nullish(),
    labels: z.array(z.string()).optional(),
  }),
  list_projects: z.strictObject({}),
  get_project: z.strictObject({ key: required }),
  list_sprints: z.strictObject({
    projectKey: required,
    status: z.enum(['planning', 'active', 'completed']).optional(),
  }),
  list_labels: z.strictObject({ projectKey: required }),
} satisfies Record<ChatToolName, z.ZodType>
