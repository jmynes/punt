/**
 * The size shown for a database export before it is made: what the estimate
 * of the server (`GET /api/admin/database/export/estimate`) adds up to for
 * the options chosen in the export form. Pure, shared by the form and tests.
 */

import type { ExportSizeEstimate } from '@/app/api/admin/database/export/estimate/route'

export interface ExportSizeOptions {
  /** Attachments and the images embedded in descriptions and comments */
  includeAttachments: boolean
  includeComments: boolean
  includeActivities: boolean
  excludeProjectIds: ReadonlySet<string>
}

/**
 * Estimated size of an export in bytes.
 *
 * The data, the profile pictures and the custom logo are always part of it.
 * "Attachments" stands for every stored file: the attachments of the
 * exported projects, their embedded images, and the files that belong to no
 * project (which an export carries whichever projects are left out).
 */
export function estimatedExportSize(
  estimate: ExportSizeEstimate | undefined,
  options: ExportSizeOptions,
): number {
  if (!estimate) return 0

  let total =
    estimate.global.estimatedBytes +
    estimate.global.avatarSizeBytes +
    (estimate.global.logoSizeBytes ?? 0)

  if (options.includeAttachments) {
    total += estimate.global.unassignedFileSizeBytes ?? 0
  }

  for (const project of estimate.projects) {
    if (options.excludeProjectIds.has(project.id)) continue

    total += project.baseEstimatedBytes

    if (options.includeAttachments) {
      total += project.attachmentSizeBytes + (project.embeddedFileSizeBytes ?? 0)
    }

    if (options.includeComments) {
      total += project.commentEstimatedBytes
    }

    if (options.includeActivities) {
      total += project.activityEstimatedBytes
    }
  }

  return total
}
