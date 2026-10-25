export const PNG_B64: string;

export interface FakeRequest {
  path: string;
  authorization: string;
  contentType: string;
  body: Buffer;
}

export interface FakeOpenAI {
  url: string;
  requests: FakeRequest[];
  /** Next response status for any endpoint, then reset to 200. */
  failNext(status: number, message: string): void;
  close(): Promise<void>;
}

export function startFakeOpenAI(port?: number): Promise<FakeOpenAI>;
