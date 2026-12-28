import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { classify, type Outcome } from "../http/outcomes.ts";
import { watchBody } from "../http/watch-body.ts";
import { announced, notify } from "../notices.ts";
import { explain } from "../refusal.ts";
import { requestText } from "../text/request.ts";

/** Answers that need an explanation besides the error that OMP shows. The others speak for themselves. */
const EXPLANATIONS: Partial<Record<Outcome, string>> = {
  "key-rejected": requestText.keyRejected,
};

/**
 * Tell the user what an inference request ran into. It only looks: every answer goes to OMP's adapter at once
 * and as it is, because OMP decides from status, text and headers whether to wait, repeat or use a fallback
 * model.
 */
export function observedFetch(fetch: FetchImpl): FetchImpl {
  // OMP's Gemini adapter tries up to four times to get the rest of a reply, also after a refusal. The user
  // needs to read the reason only once.
  let told: string | undefined;
  return async (input, init) => {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      const reason = explain(error);
      if (reason === told) throw error;
      told = reason;
      throw announced(error);
    }
    if (response.ok) return response;
    const { status } = response;
    return watchBody(response, (body) => {
      const explanation = EXPLANATIONS[classify({ status, body })];
      if (explanation) notify(explanation);
    });
  };
}
