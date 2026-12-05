export interface DeliveryChannel {
  readonly label: string;
  send(
    target: string,
    text: string,
    signal: AbortSignal,
    threadTs?: string,
    deliveryKey?: string,
  ): Promise<string>;
  classifyFailure(error: unknown): "failed" | "uncertain";
  failureCode(error: unknown): string;
}
