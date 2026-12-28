/**
 * The same answer, except that `look` gets its text as soon as the reader has all of it. Reading, waiting,
 * failing and cancelling stay with the reader. `clone()` could not do that: whoever cancels one copy waits
 * until the other one is cancelled too. A body that breaks off is not looked at.
 */
export function watchBody(response: Response, look: (body: string) => void): Response {
  if (!response.body) {
    look("");
    return response;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (!done) {
          text += decoder.decode(value, { stream: true });
          controller.enqueue(value);
          return;
        }
        // Closed first, so that nothing `look` does can turn into an error of the answer.
        controller.close();
        look(text + decoder.decode());
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  const { status, statusText, headers, url } = response;
  return Object.defineProperty(new Response(body, { status, statusText, headers }), "url", { value: url });
}
