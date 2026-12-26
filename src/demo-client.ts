import WebSocket from 'ws';

interface Event {
  type: string;
  agentId?: string;
  from?: string;
  content?: string;
  messageId?: string;
  message?: string;
}

/** Small demo client with buffered events and bounded waits. */
export class DemoClient {
  private readonly events: Event[] = [];
  private readonly pending = new Map<string, { resolve: (event: Event) => void; reject: (error: Error) => void }>();
  private failure: Error | undefined;

  constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString()) as Event;
        if (event.type === 'error') { this.fail(new Error(event.message ?? 'WebSocket request failed')); return; }
        const waiter = this.pending.get(event.type);
        if (waiter) waiter.resolve(event);
        else this.events.push(event);
      } catch { this.fail(new Error('Invalid WebSocket response')); }
    });
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => this.fail(new Error('WebSocket closed')));
  }

  private fail(error: Error): void {
    this.failure = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
  }

  next(type: string): Promise<Event> {
    if (this.failure) return Promise.reject(this.failure);
    const index = this.events.findIndex((event) => event.type === type);
    if (index !== -1) return Promise.resolve(this.events.splice(index, 1)[0]!);
    if (this.pending.has(type)) return Promise.reject(new Error(`Already waiting for ${type}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${type}`)), 5000);
      const finish = (error?: Error, event?: Event): void => {
        clearTimeout(timer);
        this.pending.delete(type);
        if (error) reject(error); else resolve(event!);
      };
      this.pending.set(type, { resolve: (event) => finish(undefined, event), reject: (error) => finish(error) });
    });
  }

  async bind(agentId: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => done(new Error('Connection timed out')), 5000);
      const done = (error?: Error): void => {
        clearTimeout(timer);
        this.socket.off('open', opened);
        this.socket.off('error', failed);
        if (error) reject(error); else resolve();
      };
      const opened = (): void => done();
      const failed = (error: Error): void => done(error);
      this.socket.once('open', opened);
      this.socket.once('error', failed);
    });
    this.socket.send(JSON.stringify({ type: 'connect', agentId }));
    const event = await this.next('connected');
    if (event.agentId !== agentId) throw new Error('Unexpected connected identity');
  }

  async send(to: string, content: string): Promise<void> {
    this.socket.send(JSON.stringify({ type: 'message', to, content }));
    await this.next('sent');
  }

  close(): void {
    this.fail(new Error('Demo client closed'));
    this.socket.terminate();
  }
}
