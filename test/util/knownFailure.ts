import { AssertionError } from 'chai'
import { it } from 'mocha'

/**
 * Registers a test that shows a filed product bug. It asserts the right
 * behaviour, and passes while an assertion fails with the bug's own `symptom`.
 * Once the body passes, the test fails and asks for a plain `it`. Any other
 * error fails the test as usual.
 */
export const knownFailure = (
  issue: string,
  title: string,
  symptom: RegExp,
  body: () => Promise<void>
): void => {
  it(`${title} (known failure: ${issue})`, async () => {
    try {
      await body()
    } catch (error: unknown) {
      if (error instanceof AssertionError && symptom.test(error.message)) return
      throw error
    }
    throw new Error(`${issue} looks fixed: make this test a plain it()`)
  })
}
