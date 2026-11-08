export const CLIENT_ID: string;
export const CLIENT_SECRET: string;

export interface MockOidc {
  issuer: string;
  close(): Promise<void>;
}

export function startMockOidc(port?: number): Promise<MockOidc>;
