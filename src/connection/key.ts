import { $envExact } from "@oh-my-pi/pi-utils";
import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";

/**
 * Clean up and check an entered key. Throws a Refusal.
 * OMP resolves saved keys like settings: some texts would run a command or be replaced by another value,
 * and then a key that was never verified would be sent.
 */
export function parseKey(input: string): string {
  const key = input.trim();
  if (!key) throw new Refusal(connectionText.keyEmpty);
  // OMP turns a pasted line break into a space or an escape sequence, so both can be a damaged key.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Refusal(connectionText.keyCharacters);
  if (key.startsWith("!")) throw new Refusal(connectionText.keyCommand);
  if (key === "N/A") throw new Refusal(connectionText.keyPlaceholder);
  if ($envExact(key)) throw new Refusal(connectionText.keyVariable);
  return key;
}
