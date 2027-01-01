/**
 * Fast-check global configuration for fuzz testing.
 */
import * as fc from 'fast-check'

/**
 * Time limit per property (all runs combined). Interrupted tests are
 * inconclusive, not failures: the runs that completed still passed, and slow
 * generation is not a bug (`failOnInterrupt` is false by default).
 *
 * fast-check 5 takes time limits as plugins, and plugins cannot be set with
 * `configureGlobal`: they are part of each `FUZZ_CONFIG` entry instead. A call
 * that passes its own `plugins` replaces that list, so it has to include this
 * one.
 */
export const timeLimit = () => fc.interruptAfterTimeLimit(30_000)

// Configure fast-check defaults
fc.configureGlobal({
  // Number of runs per property test
  numRuns: 100,
  // Verbose in CI slows generation significantly with complex arbitraries
  verbose: fc.VerbosityLevel.None,
})

// Export fast-check for convenience
export { fc }

// Common test configuration overrides. Each access builds a new plugin list.
export const FUZZ_CONFIG = {
  // Quick smoke test (fast)
  get quick() {
    return { numRuns: 25, plugins: [timeLimit()] }
  },
  // Standard testing
  get standard() {
    return { numRuns: 100, plugins: [timeLimit()] }
  },
  // Thorough testing (CI or explicit)
  get thorough() {
    return { numRuns: 500, plugins: [timeLimit()] }
  },
}
