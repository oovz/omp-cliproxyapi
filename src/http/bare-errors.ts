import type { FetchImpl } from "@oh-my-pi/pi-ai/types";

const LINE_FEED = 0x0a;
const OPENING_BRACE = 0x7b;
const DATA = new TextEncoder().encode("data: ");

/**
 * After a Gemini reply has begun, CLIProxyAPI reports an error as a bare JSON object without `data:`. OMP's
 * reader skips such a line, so the user would only see that the reply ended early. This makes it an event,
 * which the adapter reports with its status and message.
 */
export function readableErrors(fetch: FetchImpl): FetchImpl {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (!response.ok || !response.body) return response;
    return new Response(response.body.pipeThrough(markBareObjects()), response);
  };
}

/**
 * Nothing else in an event stream begins with a brace: whatever a model writes is behind `data:`, on the same
 * line. So the first byte after an empty line decides, and no text has to be held back to find out.
 */
function markBareObjects() {
  // Line feeds in a row up to the current position. The start counts like an empty line.
  let lineFeeds = 2;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let passed = 0;
      for (let at = 0; at < chunk.length; ) {
        if (chunk[at] === LINE_FEED) {
          lineFeeds += 1;
          at += 1;
          continue;
        }
        if (lineFeeds >= 2 && chunk[at] === OPENING_BRACE) {
          if (at > passed) controller.enqueue(chunk.subarray(passed, at));
          controller.enqueue(DATA);
          passed = at;
        }
        lineFeeds = 0;
        const end = chunk.indexOf(LINE_FEED, at);
        at = end === -1 ? chunk.length : end;
      }
      controller.enqueue(chunk.subarray(passed));
    },
  });
}
