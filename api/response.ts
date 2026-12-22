export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    statusText: string,
  ) {
    super("Provider HTTP " + status + " " + statusText);
  }
}
export function providerFailure(error: unknown) {
  if (error instanceof ProviderHttpError)
    return "Provider HTTP " + error.status;
  if (error instanceof Error && error.name === "TimeoutError")
    return "Provider request timed out";
  return "Provider unavailable or invalid input";
}
export async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new ProviderHttpError(response.status, response.statusText);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 2_000_000) {
      await reader.cancel();
      throw Error("size");
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
