import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/types";
import { notify } from "../notices.ts";
import { requestText } from "../text/request.ts";

/** What OMP's adapter reports when a WebSocket is refused. Nothing else tells it from other answers. */
const REFUSED = /^websocket upgrade rejected \(HTTP (\d{3})\)/;

/**
 * Tell the user what to do if CLIProxyAPI, or a proxy in front of it, refused to open a WebSocket. The adapter
 * decides whether to go on without one. It reports only a refusal after which it sends nothing.
 */
export function observeHandshake(reply: AssistantMessageEventStream): void {
  reply.result().then(
    ({ errorMessage = "" }) => {
      const explanation = explain(Number(REFUSED.exec(errorMessage)?.[1]));
      if (explanation) notify(explanation);
    },
    // OMP gets this failure from the reply itself.
    () => {},
  );
}

function explain(status: number): string | undefined {
  if (status === 401) return requestText.handshakeKeyRejected;
  if (status === 403) return requestText.handshakeDenied;
  if (status >= 300 && status < 400) return requestText.handshakeRedirected;
  return undefined;
}
