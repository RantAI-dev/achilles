// A WebSocket that records what it is asked, for tests of a document socket.
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static throwOnConstruct = false;

  readonly sent: (string | Uint8Array)[] = [];
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    if (FakeWebSocket.throwOnConstruct) throw new Error('blocked');
    FakeWebSocket.instances.push(this);
  }

  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') this.sent.push(data);
    else if (data instanceof ArrayBuffer) this.sent.push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1000 } as CloseEvent);
  }

  emitOpen(): void {
    this.onopen?.();
  }

  emitMessage(data: ArrayBuffer | Blob): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitClose(code: number): void {
    this.closed = true;
    this.onclose?.({ code } as CloseEvent);
  }
}

export const fakeWebSocketClass = FakeWebSocket as unknown as typeof WebSocket;
