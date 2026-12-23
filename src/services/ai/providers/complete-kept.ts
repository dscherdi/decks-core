import type { AiProvider, ProviderCompleteRequest } from "./AiProvider";

/** A whole reply, streamed where the provider can: a long silent request is dropped by some webviews. */
export async function completeKept(provider: AiProvider, req: ProviderCompleteRequest, onText?: (text: string) => void): Promise<string> {
  if (!provider.completeStream) {
    const text = await provider.complete(req);
    onText?.(text);
    return text;
  }
  let text = "";
  await provider.completeStream(req, (delta) => {
    text += delta;
    onText?.(delta);
  });
  return text;
}
