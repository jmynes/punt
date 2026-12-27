'use client'

import type { ComponentPropsWithoutRef, ReactNode, SyntheticEvent } from 'react'
import { useState } from 'react'

interface ImageWithFallbackProps extends Omit<ComponentPropsWithoutRef<'img'>, 'src' | 'alt'> {
  src: string
  alt: string
  /** Rendered in place of the image when it fails to load. */
  fallback: ReactNode
}

/**
 * An `<img>` that is replaced by `fallback` when it fails to load, so a missing
 * file never shows the browser's broken-image icon or alt text.
 *
 * The failure is remembered per `src`: a new `src` is always tried again.
 */
export function ImageWithFallback({
  src,
  alt,
  fallback,
  onError,
  ...props
}: ImageWithFallbackProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)

  if (failedSrc === src) {
    return <>{fallback}</>
  }

  const handleError = (event: SyntheticEvent<HTMLImageElement, Event>) => {
    setFailedSrc(src)
    onError?.(event)
  }

  return <img {...props} src={src} alt={alt} onError={handleError} />
}
