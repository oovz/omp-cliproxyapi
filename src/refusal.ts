/**
 * The extension stopped on purpose. The message says why and what the user can do, never contains a key,
 * and is shown as it is. Anything else that is thrown is a bug or a failure of the system.
 */
export class Refusal extends Error {
  override name = "Refusal";
}
