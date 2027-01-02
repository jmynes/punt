/** The checked schemas and the ones the model is given describe the same tools. */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { toolInputSchemas } from '../tool-input'
import { chatTools } from '../tools'

type Property = { enum?: string[]; anyOf?: Property[] }
type Schema = { properties?: Record<string, Property>; required?: string[] }

const enumOf = (p: Property) => (p.enum ?? p.anyOf?.find((o) => o.enum)?.enum)?.toSorted()

describe('tool input schemas', () => {
  it('there is one for every tool', () => {
    expect(Object.keys(toolInputSchemas).sort()).toEqual(chatTools.map((t) => t.name).sort())
  })

  it.each(chatTools.map((tool) => [tool.name, tool] as const))('%s', (name, tool) => {
    const checked = z.toJSONSchema(
      toolInputSchemas[name as keyof typeof toolInputSchemas],
    ) as Schema
    const told = tool.input_schema as Schema
    const properties = told.properties ?? {}

    expect(Object.keys(checked.properties ?? {}).sort()).toEqual(Object.keys(properties).sort())
    expect((checked.required ?? []).toSorted()).toEqual((told.required ?? []).toSorted())
    for (const [key, property] of Object.entries(properties)) {
      expect(enumOf(checked.properties?.[key] ?? {}), key).toEqual(enumOf(property))
    }
  })
})
