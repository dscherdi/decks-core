import type { AiProvider, ProviderCompleteRequest } from "./AiProvider";

/** A whole reply, streamed where the provider can: a long silent request is dropped by some webviews. */
export async function completeKept(provider: AiProvider, req: ProviderCompleteRequest): Promise<string> {
  if (!provider.completeStream) return provider.complete(req);
  let text = "";
  await provider.completeStream(req, (delta) => {
    text += delta;
  });
  return text;
}
